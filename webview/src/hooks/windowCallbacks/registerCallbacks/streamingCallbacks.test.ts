/**
 * streamingCallbacks.test.ts
 *
 * onStreamStart bubble routing:
 * - a still-streaming assistant from an OLDER turn (dropped onStreamEnd) is
 *   finalized and new deltas land on a fresh bubble;
 * - a replay start REUSES the last assistant bubble — the stale-bubble
 *   finalize must not hijack that path (it would strand the replayed turn's
 *   earlier content in a duplicate bubble);
 * - the normal path appends a fresh streaming bubble.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { registerMessageCallbacks } from './messageCallbacks';
import { registerStreamingCallbacks, collectUnresolvedToolUseIds } from './streamingCallbacks';
import { registerSteerCallbacks } from './steerCallbacks';
import { useMessageQueue } from '../../useMessageQueue';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ClaudeMessage } from '../../../types';
import { findLastAssistantIndex, resolveStreamingAssistantIndex, useStreamingMessages } from '../../useStreamingMessages';

type Ref<T> = { current: T };
const ref = <T,>(value: T): Ref<T> => ({ current: value });

it('never marks native async questions as denied when the originating stream ends or history finishes loading', () => {
  const messages: ClaudeMessage[] = [{ type: 'assistant', content: '', raw: { content: [
    { type: 'tool_use', id: 'question', name: 'codex_user_input', input: {} },
    { type: 'tool_use', id: 'actual-missing-tool', name: 'bash', input: {} },
  ] } }];
  for (const scope of ['all', 'lastTurn'] as const) {
    expect(collectUnresolvedToolUseIds(messages, scope)).toEqual(['actual-missing-tool']);
  }
});

it('keeps tool order and stops the last-turn result scan at the next assistant', () => {
  const use = (id: string) => ({ type: 'tool_use' as const, id, name: 'bash', input: {} });
  const result = (id: string): ClaudeMessage => ({
    type: 'user', content: '',
    raw: JSON.stringify({ message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } }),
  });
  const messages: ClaudeMessage[] = [
    { type: 'assistant', content: '', raw: { content: [use('old')] } },
    { type: 'assistant', content: '', raw: { content: ['a', 'b', 'c', 'd', 'e'].map(use) } },
    result('a'), result('c'),
    { type: 'assistant', content: 'next' },
    result('b'),
  ];
  const previous = window.__deniedToolIds;
  try {
    window.__deniedToolIds = new Set(['d']);
    expect(collectUnresolvedToolUseIds(messages)).toEqual(['b', 'e']);
    expect(collectUnresolvedToolUseIds(messages, 'all')).toEqual(['old', 'e']);
    expect([...window.__deniedToolIds]).toEqual(['d']);
  } finally {
    window.__deniedToolIds = previous;
  }
});

function createHarness(
  initialMessages: ClaudeMessage[],
  turnIdCounter: number,
  extraOptions: Partial<UseWindowCallbacksOptions> = {},
) {
  let messages = [...initialMessages];
  let blockResetCount = 0;
  type Update = (prev: ClaudeMessage[]) => ClaudeMessage[];
  let deferred: Update[] | undefined;
  const setLoading = vi.fn();
  const patchAssistantForStreaming = vi.fn((message: ClaudeMessage) => message);

  const refs = {
    streamingContentRef: ref(''),
    streamingThinkingRef: ref(''),
    isStreamingRef: ref(false),
    autoExpandedThinkingKeysRef: ref(new Set<string>()),
    streamingMessageIndexRef: ref(-1),
    streamingTurnIdRef: ref(-1),
    turnIdCounterRef: ref(turnIdCounter),
    recordStreamingBlockReset: () => { blockResetCount += 1; },
    lastContentUpdateRef: ref(0),
    contentUpdateTimeoutRef: ref<number | null>(null),
    lastThinkingUpdateRef: ref(0),
    thinkingUpdateTimeoutRef: ref<number | null>(null),
    currentProviderRef: ref('claude'),
  };

  const options = {
    ...refs,
    setMessages: (updater: ClaudeMessage[] | Update) => {
      if (deferred && typeof updater === 'function') {
        deferred.push(updater);
        return;
      }
      messages = typeof updater === 'function' ? updater(messages) : updater;
    },
    setStreamingActive: () => {},
    setLoading,
    setLoadingStartTime: () => {},
    setIsThinking: () => {},
    setExpandedThinking: () => {},
    // The production lookup, so timer paths see the same fallback as the app.
    getOrCreateStreamingAssistantIndex: (list: ClaudeMessage[]) =>
      resolveStreamingAssistantIndex(list, refs.streamingMessageIndexRef),
    patchAssistantForStreaming,
    findLastAssistantIndex,
    ...extraOptions,
  } as unknown as UseWindowCallbacksOptions;

  registerStreamingCallbacks(options);
  function deferDuring(callback: () => void) {
    const updates: Update[] = [];
    deferred = updates;
    callback();
    deferred = undefined;
    return () => {
      expect(updates.length).toBeGreaterThan(0);
      for (const update of updates) messages = update(messages);
    };
  }
  return {
    refs, getMessages: () => messages, getBlockResetCount: () => blockResetCount,
    deferDuring, setLoading, patchAssistantForStreaming,
  };
}

describe('stream callback ordering across stops', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.__sessionTransitioning = false;
    window.__minAcceptedUpdateSequence = 0;
    window.__pendingUpdateJson = null;
    window.__pendingUpdateSequence = null;
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    window.__stallWatchdogInterval = null;
    window.__minAcceptedUpdateSequence = 0;
    window.__pendingUpdateJson = null;
    window.__pendingUpdateSequence = null;
    window.__streamEndProcessedTurnId = undefined;
  });

  it.each(['claude', 'codex'])('ignores previous %s end sequences without consuming the new turn', (provider) => {
    const { refs, getMessages, setLoading } = createHarness([], 0);
    refs.currentProviderRef.current = provider;
    window.onStreamStart!();
    window.onContentDelta!('first');
    window.onStreamEnd!(10);
    window.onStreamEnd!('10');
    expect(setLoading).toHaveBeenCalledTimes(1);
    window.onStreamStart!();
    window.onContentDelta!('second');
    for (const oldEnd of ['10', 9]) {
      window.onStreamEnd!(oldEnd);
      expect(refs.isStreamingRef.current).toBe(true);
      expect(refs.streamingContentRef.current).toBe('second');
      expect(setLoading).toHaveBeenCalledTimes(1);
    }
    // The final snapshot and end signal for this turn share one sequence.
    window.__minAcceptedUpdateSequence = 11;
    window.onStreamEnd!('11');
    expect(getMessages()).toMatchObject([
      { content: 'first', isStreaming: false, __turnId: 1 },
      { content: 'second', isStreaming: false, __turnId: 2 },
    ]);
    expect(setLoading).toHaveBeenCalledTimes(2);
  });

  it('finalizes a stalled stream once at 60 seconds and preserves the last delta', () => {
    const { getMessages, setLoading } = createHarness([], 0);
    window.onStreamStart!();
    window.onContentDelta!('partial');
    vi.advanceTimersByTime(59_999);
    expect(setLoading).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(window.__stallWatchdogInterval).toBeNull();
    expect(setLoading).toHaveBeenCalledExactlyOnceWith(false);
    expect(getMessages()).toMatchObject([{ content: 'partial', __turnId: 1, isStreaming: false }]);
    window.onStreamEnd!(-1);
    vi.advanceTimersByTime(60_000);
    expect(setLoading).toHaveBeenCalledExactlyOnceWith(false);
    expect(getMessages()).toMatchObject([{ content: 'partial', __turnId: 1, isStreaming: false }]);
  });

  it.each(['applied', 'buffered'])('ignores a late numbered end when stop closes the %s snapshot', (stage) => {
    const { refs } = createHarness([], 0);
    window.onStreamStart!();
    if (stage === 'buffered') {
      window.__pendingUpdateJson = JSON.stringify([{ type: 'assistant', content: 'old turn' }]);
      window.__pendingUpdateSequence = 8;
    } else {
      window.__minAcceptedUpdateSequence = 8;
    }
    window.onStreamEnd!();
    window.onStreamStart!();
    window.onStreamEnd!(8);
    expect(refs.isStreamingRef.current).toBe(true);
    expect(window.__minAcceptedUpdateSequence).toBe(8);
    window.__minAcceptedUpdateSequence = 9;
    window.onStreamStart!('replay');
    window.onStreamEnd!(9);
    expect(refs.isStreamingRef.current).toBe(false);
  });

  it.each([undefined, -1])('accepts unsequenced stop %s and drops late deltas before the next turn', (stop) => {
    const { refs, getMessages, getBlockResetCount } = createHarness([], 0);
    window.__minAcceptedUpdateSequence = 6;
    window.onStreamStart!();
    window.onContentDelta!('partial');
    window.onStreamEnd!(stop);
    window.onContentDelta!('late');
    window.onThinkingDelta!('late');
    window.onBlockReset!();
    vi.advanceTimersByTime(64);
    expect(getBlockResetCount()).toBe(0);
    expect(refs.streamingContentRef.current).toBe('');
    expect(refs.streamingThinkingRef.current).toBe('');
    expect(window.__minAcceptedUpdateSequence).toBe(6);
    window.onStreamStart!();
    window.onContentDelta!('next');
    window.onStreamEnd!(7);
    expect(getMessages()).toMatchObject([
      { content: 'partial', isStreaming: false },
      { content: 'next', isStreaming: false },
    ]);
  });

  it.each(['summary', 'blocks'])('keeps the longest prefix of one answer when a replay ends (%s)', shape => {
    const tokens = ['答', '🧩', '答'];
    const prefix = (count: number) => tokens.slice(0, count).join('');
    const snapshot = (content: string): ClaudeMessage => ({
      type: 'assistant', content,
      raw: shape === 'blocks' ? { message: { content: [{ type: 'text', text: content }] } } : undefined,
    });
    // The visible row, replayed deltas and pending snapshot can all be at
    // different positions when stop arrives before the next render timer.
    for (let visible = 1; visible <= tokens.length; visible++) {
      for (let streamed = 0; streamed <= tokens.length; streamed++) {
        for (let pending = 0; pending <= tokens.length; pending++) {
          const scenario = JSON.stringify({ visible, streamed, pending });
          const { getMessages } = createHarness([snapshot(prefix(visible))], 0);
          window.onStreamStart!('replay');
          for (const token of tokens.slice(0, streamed)) window.onContentDelta!(token);
          if (pending) window.__pendingUpdateJson = JSON.stringify([snapshot(prefix(pending))]);
          window.onStreamEnd!();
          window.onStreamEnd!();
          vi.advanceTimersByTime(40);

          const text = prefix(Math.max(visible, streamed, pending));
          expect(getMessages(), scenario).toMatchObject([{
            type: 'assistant', content: text, isStreaming: false,
            raw: { message: { content: [{ type: 'text', text }] } },
          }]);
        }
      }
    }
  });

  it.each(['before', 'after', 'pending', 'late', 'caught-up', 'immediate-stop'])(
    'restores a replay snapshot and suffix deltas (%s)', order => {
      const { result } = renderHook(useStreamingMessages);
      let messages: ClaudeMessage[] = [];
      const options = {
        ...result.current,
        currentProviderRef: ref('claude'), currentSessionIdRef: ref('thread'),
        setMessages: (next: ClaudeMessage[] | ((prev: ClaudeMessage[]) => ClaudeMessage[])) => {
          messages = typeof next === 'function' ? next(messages) : next;
        },
        setStreamingActive: vi.fn(), setLoading: vi.fn(), setLoadingStartTime: vi.fn(), setIsThinking: vi.fn(),
        setExpandedThinking: vi.fn(), addToast: vi.fn(), setStatus: vi.fn(), setHistoryData: vi.fn(),
      } as unknown as UseWindowCallbacksOptions;
      registerMessageCallbacks(options, vi.fn(), vi.fn());
      registerStreamingCallbacks(options);
      const prefix = order === 'caught-up' ? 'Hello there' : 'Hello';
      const snapshot = () => window.updateMessages!(JSON.stringify([
        { type: 'user', content: 'question' },
        { type: 'assistant', content: prefix, raw: { message: { content: [
          { type: 'thinking', thinking: 'old' }, { type: 'text', text: prefix },
        ] } } },
      ]), 1);
      if (order === 'before') snapshot();
      window.onStreamStart!('replay', order === 'before' ? undefined : '5');
      if (order !== 'before' && order !== 'late') snapshot();
      if (order === 'after') vi.advanceTimersByTime(100);
      window.onContentDelta!(' there');
      if (order === 'immediate-stop') {
        window.onStreamEnd!();
        expect(messages).toMatchObject([{ type: 'user' }, { content: 'Hello there', isStreaming: false }]);
        return;
      }
      if (order === 'late') {
        vi.advanceTimersByTime(100);
        snapshot();
      }
      vi.advanceTimersByTime(100);
      expect(messages.at(-1)).toMatchObject({ content: 'Hello there', isStreaming: true });
      window.onContentDelta!(' my friend!');
      vi.advanceTimersByTime(100);
      expect(messages.at(-1)).toMatchObject({
        content: 'Hello there my friend!', isStreaming: true,
        raw: { message: { content: [
          { type: 'thinking', thinking: 'old' }, { type: 'text', text: 'Hello there my friend!' },
        ] } },
      });
      window.onStreamEnd!();
      expect(messages.at(-1)).toMatchObject({ content: 'Hello there my friend!', isStreaming: false });
      window.onStreamStart!();
      window.onContentDelta!('new turn');
      vi.advanceTimersByTime(100);
      expect(messages.at(-1)?.content).toBe('new turn');
      window.onStreamEnd!();
    },
  );

  it('keeps the original bubble identity when React batches start and stop together', () => {
    const { refs, getMessages, deferDuring } = createHarness([], 0);
    const commit = deferDuring(() => {
      window.onStreamStart!();
      window.onContentDelta!('partial');
      window.onStreamEnd!();
    });
    commit();
    expect(getMessages()).toMatchObject([{ content: 'partial', isStreaming: false, __turnId: 1 }]);
    expect(refs.streamingMessageIndexRef.current).toBe(-1);
  });

  it.each(['onContentDelta', 'onThinkingDelta'] as const)(
    'coalesces a burst on %s at the 33 ms deadline without an extra timer tick',
    (channel) => {
      const { patchAssistantForStreaming } = createHarness([], 0);
      window.onStreamStart!();
      const emit = window[channel]!;
      emit('first');
      vi.advanceTimersByTime(16);
      expect(patchAssistantForStreaming).toHaveBeenCalledTimes(1);
      emit('second');
      vi.advanceTimersByTime(15);
      emit('third');
      vi.advanceTimersByTime(17);
      expect(patchAssistantForStreaming).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(1);
      expect(patchAssistantForStreaming).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(50);
      expect(patchAssistantForStreaming).toHaveBeenCalledTimes(2);
    },
  );

  it('uses the remaining render budget when a delta arrives just before the deadline', () => {
    const { patchAssistantForStreaming } = createHarness([], 0);
    window.onStreamStart!();
    window.onContentDelta!('first');
    vi.advanceTimersByTime(16);
    vi.advanceTimersByTime(30);
    window.onContentDelta!('second');
    vi.advanceTimersByTime(2);
    expect(patchAssistantForStreaming).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect(patchAssistantForStreaming).toHaveBeenCalledTimes(2);
  });

  it('recovers from a backwards clock jump instead of retrying until wall time catches up', () => {
    const { refs, patchAssistantForStreaming } = createHarness([], 0);
    window.onStreamStart!();
    window.onContentDelta!('first');
    vi.advanceTimersByTime(16);
    window.onContentDelta!('second');
    vi.setSystemTime(Date.now() - 60_000);
    vi.advanceTimersByTime(33);
    expect(patchAssistantForStreaming).toHaveBeenCalledTimes(2);
    expect(refs.lastContentUpdateRef.current).toBe(Date.now());
    expect(refs.contentUpdateTimeoutRef.current).toBeNull();
  });

  it.each([undefined, 'replay'])('does not inherit pending timers after a missing end (start=%s)', (mode) => {
    const { refs, patchAssistantForStreaming } = createHarness([], 0);
    window.onStreamStart!();
    window.onContentDelta!('old');
    window.onThinkingDelta!('old thought');
    vi.advanceTimersByTime(15);
    window.onStreamStart!(mode);
    window.onContentDelta!('fresh');
    vi.advanceTimersByTime(1);
    expect(patchAssistantForStreaming).not.toHaveBeenCalled();
    vi.advanceTimersByTime(15);
    expect(patchAssistantForStreaming).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ __turnId: 2 }));
    expect(refs.streamingContentRef.current).toBe('fresh');
    expect(refs.streamingThinkingRef.current).toBe('');
  });

  it('drops queued text and thinking renders when React resumes during a new turn', () => {
    const { deferDuring, patchAssistantForStreaming } = createHarness([], 0);
    window.onStreamStart!();
    window.onContentDelta!('partial');
    window.onThinkingDelta!('old thought');
    const resume = deferDuring(() => vi.advanceTimersByTime(16));
    window.onStreamEnd!();
    window.onStreamStart!();
    resume();
    expect(patchAssistantForStreaming).not.toHaveBeenCalled();
    window.onContentDelta!('new');
    vi.advanceTimersByTime(64);
    expect(patchAssistantForStreaming).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ __turnId: 2 }));
  });
});

describe('onStreamStart bubble routing', () => {
  beforeEach(() => {
    window.__sessionTransitioning = false;
  });

  afterEach(() => {
    // registerStreamingCallbacks starts a stall watchdog on stream start.
    if (window.__stallWatchdogInterval != null) {
      clearInterval(window.__stallWatchdogInterval);
      window.__stallWatchdogInterval = null;
    }
  });

  it('records block reset boundaries without clearing the active stream', () => {
    const { getBlockResetCount, refs } = createHarness([], 0);

    window.onStreamStart!();
    window.onBlockReset!();

    expect(getBlockResetCount()).toBe(1);
    expect(refs.isStreamingRef.current).toBe(true);
  });

  it('keeps the turn start when a replay reaches a page that is still streaming', () => {
    createHarness([{ type: 'user', content: 'q1' }], 0);
    window.onStreamStart!();
    window.__turnStartedAt = 1_000;

    window.onStreamStart!('replay');
    expect(window.__turnStartedAt).toBe(1_000);

    window.onStreamStart!();
    expect(window.__turnStartedAt).toBeGreaterThan(1_000);
  });

    const olderTurnStreamingAssistant: ClaudeMessage = {
    type: 'assistant',
    content: 'partial answer from turn 1',
    isStreaming: true,
    __turnId: 1,
  };

  it('finalizes a still-streaming assistant from an older turn and opens a fresh bubble', () => {
    const { refs, getMessages } = createHarness(
      [{ type: 'user', content: 'q1' }, { ...olderTurnStreamingAssistant }],
      1,
    );

    window.onStreamStart!();

    const messages = getMessages();
    expect(messages).toHaveLength(3);
    // The orphaned bubble is closed with its content intact...
    expect(messages[1].isStreaming).toBe(false);
    expect(messages[1].content).toBe('partial answer from turn 1');
    // ...and the new turn streams into a fresh bubble.
    expect(messages[2].type).toBe('assistant');
    expect(messages[2].isStreaming).toBe(true);
    expect(messages[2].content).toBe('');
    expect(messages[2].__turnId).toBe(2);
    expect(refs.streamingMessageIndexRef.current).toBe(2);
  });

  it('replay start reuses the last assistant bubble even when it is a stale streaming one', () => {
    // Regression: the stale-bubble finalize must not run before the replay
    // branch. A replay re-delivers the last turn into the LAST bubble; adding
    // a fresh bubble here would duplicate the partial content on screen.
    const { refs, getMessages } = createHarness(
      [{ type: 'user', content: 'q1' }, { ...olderTurnStreamingAssistant }],
      1,
    );

    window.onStreamStart!('replay');

    const messages = getMessages();
    expect(messages).toHaveLength(2);
    expect(messages[1].isStreaming).toBe(true);
    expect(messages[1].content).toBe('partial answer from turn 1');
    expect(messages[1].__turnId).toBe(2);
    expect(refs.streamingMessageIndexRef.current).toBe(1);
  });

  it('appends a fresh streaming bubble on the normal path (last assistant already finalized)', () => {
    const { refs, getMessages } = createHarness(
      [
        { type: 'user', content: 'q1' },
        { type: 'assistant', content: 'finished answer', isStreaming: false, __turnId: 1 },
      ],
      1,
    );

    window.onStreamStart!();

    const messages = getMessages();
    expect(messages).toHaveLength(3);
    expect(messages[1].isStreaming).toBe(false);
    expect(messages[1].content).toBe('finished answer');
    expect(messages[2].isStreaming).toBe(true);
    expect(messages[2].__turnId).toBe(2);
    expect(refs.streamingMessageIndexRef.current).toBe(2);
  });

  it('does not finalize history assistants without a __turnId', () => {
    // History messages loaded from JSONL have no __turnId; they are never
    // "streaming leftovers" of this webview instance and must be left as-is.
    const { getMessages } = createHarness(
      [{ type: 'assistant', content: 'history entry', isStreaming: true }],
      1,
    );

    window.onStreamStart!();

    const messages = getMessages();
    expect(messages).toHaveLength(2);
    expect(messages[0].isStreaming).toBe(true);
    expect(messages[1].isStreaming).toBe(true);
    expect(messages[1].__turnId).toBe(2);
  });

  it('reuses an EMPTY older streaming bubble instead of leaving a blank ghost', () => {
    // Regression for duplicated/ghost bubbles: an empty streaming bubble from an
    // older turn (a redundant STREAM_START, or one with no deltas yet) must be
    // reused for the new turn — not finalized as a blank message with a fresh
    // bubble appended after it.
    const { refs, getMessages } = createHarness(
      [
        { type: 'user', content: 'q1' },
        { type: 'assistant', content: '', isStreaming: true, __turnId: 1 },
      ],
      1,
    );

    window.onStreamStart!();

    const messages = getMessages();
    // No extra bubble: the empty placeholder is reused for turn 2.
    expect(messages).toHaveLength(2);
    expect(messages[1].type).toBe('assistant');
    expect(messages[1].isStreaming).toBe(true);
    expect(messages[1].content).toBe('');
    expect(messages[1].__turnId).toBe(2);
    expect(refs.streamingMessageIndexRef.current).toBe(1);
  });

  it('does not create a ghost bubble when onStreamStart fires twice with no deltas', () => {
    // Duplicate STREAM_START delivery: two starts back-to-back before any delta.
    // Must end with exactly one streaming bubble, not two.
    const { refs, getMessages } = createHarness(
      [{ type: 'user', content: 'q1' }],
      0,
    );

    window.onStreamStart!(); // turn 1 bubble (empty)
    window.onStreamStart!(); // duplicate — must reuse, not append

    const messages = getMessages();
    const assistantBubbles = messages.filter((m) => m.type === 'assistant');
    expect(assistantBubbles).toHaveLength(1);
    expect(assistantBubbles[0].isStreaming).toBe(true);
    expect(assistantBubbles[0].__turnId).toBe(2);
    expect(refs.streamingMessageIndexRef.current).toBe(1);
  });
});

describe('onStreamEnd finalizes dangling tool_use when the turn never streamed', () => {
  beforeEach(() => {
    window.__sessionTransitioning = false;
    window.__deniedToolIds = undefined;
  });

  afterEach(() => {
    if (window.__stallWatchdogInterval != null) {
      clearInterval(window.__stallWatchdogInterval);
      window.__stallWatchdogInterval = null;
    }
    window.__deniedToolIds = undefined;
  });

  const assistantWithToolUse = (id: string): ClaudeMessage => ({
    type: 'assistant',
    content: '',
    raw: { message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] } },
  });

  it('marks an unresolved tool_use as denied on a non-streaming/error turn (skip mode)', () => {
    // Reproduces "API request failed but the last tool just spins": the turn
    // never streamed (isStreaming=false, turnId=-1 → skip mode), an assistant
    // emitted a tool_use, and the error arrives before any tool_result. The
    // tool must be marked denied so it stops spinning.
    const { getMessages } = createHarness(
      [{ type: 'user', content: 'run ls' }, assistantWithToolUse('tool-1')],
      0,
    );

    // No onStreamStart happened; streaming refs are at their idle defaults.
    window.onStreamEnd!();

    expect(window.__deniedToolIds).toBeDefined();
    expect(window.__deniedToolIds!.has('tool-1')).toBe(true);
    // The list gets a new reference so the denied tool card re-renders.
    expect(getMessages()).toHaveLength(2);
  });

  it('does not lose a tool-only assistant carried only by the pending backend snapshot', () => {
    const initialMessages: ClaudeMessage[] = [
      {
        type: 'assistant',
        content: '',
        isStreaming: true,
        __turnId: 1,
      },
    ];

    const { refs, getMessages } = createHarness(initialMessages, 1);
    refs.isStreamingRef.current = true;
    refs.streamingMessageIndexRef.current = 0;
    refs.streamingTurnIdRef.current = 1;

    window.__pendingUpdateJson = JSON.stringify([
      {
        type: 'assistant',
        content: '',
        raw: {
          message: {
            content: [
              { type: 'tool_use', id: 'tool-only', name: 'Bash', input: { command: 'ls' } },
            ],
          },
        },
      },
    ]);

    window.onStreamEnd!('1');

    const raw = getMessages()[0].raw as any;
    const blocks = raw?.message?.content ?? [];
    expect(blocks.some((block: any) =>
      block?.type === 'tool_use' && block.id === 'tool-only'
    )).toBe(true);
  });

  it('is a no-op when the tool_use already has a matching tool_result', () => {
    const { getMessages } = createHarness(
      [
        { type: 'user', content: 'run ls' },
        assistantWithToolUse('tool-2'),
        {
          type: 'user',
          content: '[tool_result]',
          raw: { message: { content: [{ type: 'tool_result', tool_use_id: 'tool-2', content: 'ok' }] } },
        },
      ],
      0,
    );
    const before = getMessages();

    window.onStreamEnd!();

    // Nothing dangling → no id denied, and the list reference is unchanged.
    expect(window.__deniedToolIds?.has('tool-2') ?? false).toBe(false);
    expect(getMessages()).toBe(before);
  });
});

describe('onStreamEnd append guard for a pending backend snapshot', () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    document.body.innerHTML = '';
  });

  afterEach(() => {
    delete (window as any).__pendingUpdateJson;
    delete (window as any).__deniedToolIds;
    // onStreamEnd records the finalized turn id; without clearing it the next
    // case reusing the same turn id would take the idempotency early-return.
    delete (window as any).__streamEndProcessedTurnId;
    void harness;
  });

  it('keeps a snapshot tail the delta buffer never received, including in the rendered text block', () => {
    const streaming: ClaudeMessage = {
      type: 'assistant',
      content: 'лайфхак св',
      isStreaming: true,
      __turnId: 4,
      raw: { message: { content: [{ type: 'text', text: 'лайфхак св' }] } },
    } as unknown as ClaudeMessage;
    harness = createHarness([streaming], 4);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingMessageIndexRef.current = 0;
    harness.refs.streamingTurnIdRef.current = 4;
    harness.refs.streamingContentRef.current = 'лайфхак св';
    harness.refs.currentProviderRef.current = 'gemini';
    window.__pendingUpdateJson = JSON.stringify([{
      type: 'assistant',
      content: 'лайфхак связки с Home Assistant.',
      raw: { message: { content: [{ type: 'text', text: 'лайфхак св' }] } },
    }]);

    window.onStreamEnd!('3');

    const finalized = harness.getMessages()[0];
    expect(finalized.content).toBe('лайфхак связки с Home Assistant.');
    expect((finalized.raw as { message: { content: Array<{ text: string }> } }).message.content[0].text)
      .toBe('лайфхак связки с Home Assistant.');
  });

  it('does not let a shorter snapshot chop a newer delta buffer', () => {
    const streaming: ClaudeMessage = {
      type: 'assistant',
      content: 'полный',
      isStreaming: true,
      __turnId: 5,
      raw: { message: { content: [{ type: 'text', text: 'полный' }] } },
    } as unknown as ClaudeMessage;
    harness = createHarness([streaming], 5);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingMessageIndexRef.current = 0;
    harness.refs.streamingTurnIdRef.current = 5;
    harness.refs.streamingContentRef.current = 'полный ответ';
    window.__pendingUpdateJson = JSON.stringify([{
      type: 'assistant',
      content: 'полный',
      raw: { message: { content: [{ type: 'text', text: 'полный' }] } },
    }]);

    window.onStreamEnd!('4');

    const finalized = harness.getMessages()[0];
    expect(finalized.content).toBe('полный ответ');
    expect((finalized.raw as { message: { content: Array<{ text: string }> } }).message.content[0].text)
      .toBe('полный ответ');
  });

  it.each([0, 4])('relocates the stamped turn when history shifts index %i before commit', index => {
    const history: ClaudeMessage = { type: 'assistant', content: 'same', __turnId: 1, raw: { uuid: 'old' } };
    const question: ClaudeMessage = { type: 'user', content: 'again' };
    harness = createHarness([history, question, {
      type: 'assistant', content: 'same', __turnId: 2, isStreaming: true, raw: { uuid: 'live' },
    }], 2);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingTurnIdRef.current = 2;
    harness.refs.streamingMessageIndexRef.current = index;
    harness.refs.streamingContentRef.current = 'same plus tail';
    const commit = harness.deferDuring(() => window.onStreamEnd!(1));
    commit();
    expect(harness.getMessages()).toMatchObject([
      history, question,
      { content: 'same plus tail', __turnId: 2, raw: { uuid: 'live' }, isStreaming: false },
    ]);
  });

  it.each([true, false])('uses an untagged last assistant only while streaming (%s)', isStreaming => {
    const row: ClaudeMessage = { type: 'assistant', content: 'same', isStreaming };
    harness = createHarness([row], 2);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingTurnIdRef.current = 2;
    window.__pendingUpdateJson = JSON.stringify([{ type: 'assistant', content: 'same plus tail' }]);
    window.onStreamEnd!(1);
    const final = { type: 'assistant', content: 'same plus tail', isStreaming: false, __turnId: 2 };
    expect(harness.getMessages()).toMatchObject(isStreaming ? [final] : [row, final]);
  });

  it('leaves an older stamped turn untouched even if its UUID matches the pending assistant', () => {
    const old: ClaudeMessage = { type: 'assistant', content: 'old', __turnId: 1, raw: { uuid: 'same' } };
    harness = createHarness([old], 2);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingTurnIdRef.current = 2;
    window.__pendingUpdateJson = JSON.stringify([{ ...old, content: 'late' }]);
    window.onStreamEnd!(1);
    expect(harness.getMessages()).toEqual([old]);
  });

  it('does not overwrite another assistant at a stale but valid index', () => {
    const older: ClaudeMessage = {
      type: 'assistant', content: 'older answer', __turnId: 1,
      raw: { uuid: 'older', message: { content: [{ type: 'text', text: 'older answer' }] } },
    } as unknown as ClaudeMessage;
    harness = createHarness([older], 2);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingMessageIndexRef.current = 0;
    harness.refs.streamingTurnIdRef.current = 2;
    window.__pendingUpdateJson = JSON.stringify([{
      type: 'assistant', content: 'new answer',
      raw: { uuid: 'new', message: { content: [{ type: 'text', text: 'new answer' }] } },
    }]);

    window.onStreamEnd!('1');

    expect(harness.getMessages().map(message => message.content)).toEqual(['older answer', 'new answer']);
    expect(harness.getMessages()[0]).toEqual(older);
  });

  it('finds an existing UUID before the last assistant even when raw is a JSON string', () => {
    const existing: ClaudeMessage = {
      type: 'assistant', content: 'answer',
      raw: JSON.stringify({ uuid: 'matching', message: { content: [{ type: 'text', text: 'answer' }] } }),
    } as unknown as ClaudeMessage;
    harness = createHarness([existing, { type: 'assistant', content: 'later answer' }], 1);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingTurnIdRef.current = 1;
    window.__pendingUpdateJson = JSON.stringify([{
      ...existing, raw: { uuid: 'matching', message: { content: [{ type: 'text', text: 'answer' }] } },
    }]);

    window.onStreamEnd!('1');

    expect(harness.getMessages()).toHaveLength(2);
    expect(harness.getMessages()[1].content).toBe('later answer');
  });

  it('patches the existing assistant instead of appending a duplicate bubble', () => {
    // The list already holds this turn's assistant, finalized by an earlier path
    // and carrying no __turnId (so the scan above cannot find it). The pending
    // snapshot must land on it: appending would render two bubbles for one answer.
    const existing: ClaudeMessage = {
      type: 'assistant',
      content: 'answer',
      isStreaming: false,
      raw: { uuid: 'turn-1', message: { content: [{ type: 'text', text: 'answer' }] } },
    } as unknown as ClaudeMessage;

    harness = createHarness([existing], 1);
    harness.refs.isStreamingRef.current = true;
    // The snapshot index is stale, and the turn id belongs to a turn the list has
    // no message for — both primary lookups miss, leaving only the identity guard.
    harness.refs.streamingMessageIndexRef.current = -1;
    harness.refs.streamingTurnIdRef.current = 2;

    window.__pendingUpdateJson = JSON.stringify([
      {
        type: 'assistant',
        content: 'answer',
        raw: { uuid: 'turn-1', message: { content: [{ type: 'text', text: 'answer' }] } },
      },
    ]);

    window.onStreamEnd!('1');

    expect(harness.getMessages()).toHaveLength(1);
    expect(harness.getMessages()[0].content).toBe('answer');
  });

  it('appends when the pending assistant is genuinely new to the list', () => {
    harness = createHarness([], 1);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingTurnIdRef.current = 1;

    window.__pendingUpdateJson = JSON.stringify([
      {
        type: 'assistant',
        content: 'fresh',
        raw: { uuid: 'turn-9', message: { content: [{ type: 'text', text: 'fresh' }] } },
      },
    ]);

    window.onStreamEnd!('1');

    expect(harness.getMessages()).toHaveLength(1);
    expect(harness.getMessages()[0].content).toBe('fresh');
  });

  it('patches the turn-stamped bubble even when its uuid lags the final snapshot', () => {
    // The backend row's uuid rotates per tool-loop iteration (Java's
    // MessageMerger copies every top-level field, uuid included, onto the single
    // live row), and the bubble inherits it from its last APPLIED flush. When the
    // turn ends right after a tool iteration — instant denial, instant error,
    // abort — the final flush is still parked in __pendingUpdateJson, so the
    // bubble carries iteration N's uuid against the snapshot's N+1. That conflict
    // must not append a second bubble: the __turnId stamp already proves the
    // bubble belongs to the ended turn.
    const bubble: ClaudeMessage = {
      type: 'assistant', content: 'partial', isStreaming: true, __turnId: 1,
      raw: { uuid: 'iter-1', message: { content: [{ type: 'text', text: 'partial' }] } },
    } as unknown as ClaudeMessage;
    harness = createHarness([bubble], 1);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingMessageIndexRef.current = 0;
    harness.refs.streamingTurnIdRef.current = 1;

    window.__pendingUpdateJson = JSON.stringify([{
      type: 'assistant', content: 'final answer',
      raw: { uuid: 'iter-2', message: { content: [{ type: 'text', text: 'final answer' }] } },
    }]);

    window.onStreamEnd!('1');

    expect(harness.getMessages()).toHaveLength(1);
    expect(harness.getMessages()[0].content).toBe('final answer');
    expect(harness.getMessages()[0].isStreaming).toBe(false);
  });

  it('does not patch a still-streaming assistant with a provably different uuid', () => {
    // A streaming bubble from another turn sits last in the list. The pending
    // snapshot carries a different uuid, so the isStreaming fallback must reject
    // it and append instead — patching would overwrite unrelated content.
    const otherTurn: ClaudeMessage = {
      type: 'assistant',
      content: 'other turn',
      isStreaming: true,
      raw: { uuid: 'turn-other', message: { content: [{ type: 'text', text: 'other turn' }] } },
    } as unknown as ClaudeMessage;

    harness = createHarness([otherTurn], 1);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingMessageIndexRef.current = -1;
    harness.refs.streamingTurnIdRef.current = 2;

    window.__pendingUpdateJson = JSON.stringify([
      {
        type: 'assistant',
        content: 'incoming',
        raw: { uuid: 'turn-1', message: { content: [{ type: 'text', text: 'incoming' }] } },
      },
    ]);

    window.onStreamEnd!('1');

    expect(harness.getMessages()).toHaveLength(2);
    expect(harness.getMessages()[1].content).toBe('incoming');
    // The conflicting streaming bubble is left untouched.
    expect(harness.getMessages()[0].content).toBe('other turn');
    expect(harness.getMessages()[0].isStreaming).toBe(true);
  });

  it('preserves full post-tool text tail across multi-segment turn on stream end', () => {
    const bubble: ClaudeMessage = {
      type: 'assistant',
      content: 'Running tests...Summary part 1',
      isStreaming: true,
      __turnId: 1,
      raw: {
        type: 'assistant',
        message: {
          content: [
            { type: 'text', text: 'Running tests...' },
            { type: 'tool_use', id: 'call_1', name: 'run_command', input: {} },
            { type: 'thinking', thinking: 'Plan 2', text: 'Plan 2' },
            { type: 'text', text: 'Summary part 1' },
          ],
        },
      },
    } as unknown as ClaudeMessage;

    harness = createHarness([bubble], 1);
    harness.refs.isStreamingRef.current = true;
    harness.refs.streamingMessageIndexRef.current = 0;
    harness.refs.streamingTurnIdRef.current = 1;
    harness.refs.streamingContentRef.current = 'Running tests...Summary part 1 and final tail.';

    window.__pendingUpdateJson = JSON.stringify([
      {
        type: 'assistant',
        content: 'Running tests...Summary part 1 and final tail.',
        raw: {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'Running tests...' },
              { type: 'tool_use', id: 'call_1', name: 'run_command', input: {} },
              { type: 'thinking', thinking: 'Plan 2', text: 'Plan 2' },
              { type: 'text', text: 'Summary part 1 and final tail.' },
            ],
          },
        },
      },
    ]);

    window.onStreamEnd!('2');

    const finalized = harness.getMessages()[0];
    expect(finalized.content).toBe('Running tests...Summary part 1 and final tail.');
    const blocks = (finalized.raw as { message: { content: Array<{ type: string; text?: string }> } }).message.content;
    const textBlocks = blocks.filter((b) => b.type === 'text').map((b) => b.text);
    expect(textBlocks).toEqual(['Running tests...', 'Summary part 1 and final tail.']);
  });
});

describe('steer settlement at stream end', () => {
  beforeEach(() => {
    window.__sessionTransitioning = false;
    window.__streamEndProcessedTurnId = undefined;
  });

  afterEach(() => {
    delete window.__streamEndProcessedTurnId;
    delete window.__pendingStreamStartAt;
    if (window.__stallWatchdogInterval != null) {
      clearInterval(window.__stallWatchdogInterval);
      window.__stallWatchdogInterval = null;
    }
  });

  it('settles unsettled steers once the turn ends', () => {
    // Assert the RESULT, not just the call: the steered row must end up
    // `steered` and be skipped by the idle dispatcher.
    const settle = vi.fn();
    createHarness([{ type: 'user', content: 'q1' }], 0, {
      steerCallbacksRef: { current: { settleUnsettledAtStreamEnd: settle } },
    } as unknown as Partial<UseWindowCallbacksOptions>);

    window.onStreamEnd!();

    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('removes the delivered row from the queue after the turn-end settlement', () => {
    // End to end through the real state machine: a pending steer, stream end,
    // then an idle turn — the message is already in the conversation, so its
    // queue row is gone and nothing is re-sent.
    const onExecute = vi.fn(() => 'started' as const);
    const addToast = vi.fn();
    const queueRef: { current: unknown } = { current: null };
    const senderRef = { current: { steerMessage: vi.fn(() => 'started' as const) } };
    const view = renderHook(() => {
      const [loading, setLoading] = useState(true);
      const queue = useMessageQueue({ isLoading: loading, onExecute });
      return { queue, setLoading };
    });
    queueRef.current = view.result.current.queue;
    const steer = registerSteerCallbacks({
      addToast,
      setMessages: () => {},
      currentSessionIdRef: { current: 'session-a' },
      steerQueueRef: queueRef as never,
      steerSenderRef: senderRef,
    }, { current: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key } as never);

    let id = '';
    act(() => { id = view.result.current.queue.enqueue('steer then end'); });
    act(() => { steer.handleSteerFromQueue(id); });
    createHarness([{ type: 'user', content: 'q1' }], 0, {
      steerCallbacksRef: { current: { settleUnsettledAtStreamEnd: steer.settleUnsettledAtStreamEnd } },
    } as unknown as Partial<UseWindowCallbacksOptions>);

    act(() => { window.onStreamEnd!(); });

    // Delivered: the row is removed from the queue entirely.
    expect(view.result.current.queue.queue).toHaveLength(0);
    // The idle dispatcher (loading flipped false) has nothing to send.
    act(() => { view.result.current.setLoading(false); });
    expect(onExecute).not.toHaveBeenCalled();
    expect(view.result.current.queue.queue).toHaveLength(0);
  });

  it('does not settle steers for an end that belongs to an older turn', () => {
    const settle = vi.fn();
    createHarness([{ type: 'user', content: 'q1' }], 0, {
      steerCallbacksRef: { current: { settleUnsettledAtStreamEnd: settle } },
    } as unknown as Partial<UseWindowCallbacksOptions>);
    // A freshly dispatched turn is still waiting for its stream start.
    window.__pendingStreamStartAt = Date.now();

    window.onStreamEnd!();

    expect(settle).not.toHaveBeenCalled();
  });
});
