import { renderHook } from '@testing-library/react';
import type { SetStateAction } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClaudeMessage } from '../../../types';
import {
  commitPendingSessionTransition,
  finishSessionTransition,
  prepareSessionTransition,
} from '../../../utils/sessionTransitionState';
import { clearPendingStreamStart, markPendingStreamStart } from '../../../utils/streamLifecycle';
import { useStreamingMessages } from '../../useStreamingMessages';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import { buildResetTransientUiState } from '../sessionTransition';
import { registerMessageStatus } from './messageStatus';
import { registerStreamingCallbacks } from './streamingCallbacks';

const completed = 'tab_status_changed:{"status":"completed"}';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-01-02T03:04:05Z'));
  for (const key of [
    '__tabCompletion', 'showLoading', 'showThinkingStatus', 'showSummary', 'setHistoryData', 'updateStatus',
    'onStreamStart', 'onStreamEnd', 'onContentDelta', 'onThinkingDelta', 'onPermissionDenied',
    'onStreamingHeartbeat', 'onBlockReset', 'onCompactionBoundary', '__flushDeferredStreamingRenders',
    '__sessionTransitioning', '__seedStreamingReplay', '__turnStartedAt', '__lastStreamActivityAt',
    '__minAcceptedUpdateSequence', '__previousTurnSequence', '__streamEndProcessedTurnId',
    '__lastStreamEndedAt', '__lastStreamEndedTurnId', '__deniedToolIds', '__stallWatchdogInterval',
    '__pendingUpdateJson', '__pendingUpdateTimer', '__pendingUpdateSequence', '__streamingDeltaRenderDeferred',
    '__pendingStreamStartAt', '__pendingStreamClientMessageId', '__resetActiveInterTurnId',
  ]) vi.stubGlobal(key, undefined);
});

afterEach(() => {
  finishSessionTransition();
  clearPendingStreamStart();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// Keep the real delta buffers and patches. Delay only the React message queue
// so another bridge callback can arrive between scheduling and committing it.
function register(provider = 'claude', initial: ClaudeMessage[] = []) {
  const hook = renderHook(useStreamingMessages);
  const refs = hook.result.current;
  const events: string[] = [];
  const queue: SetStateAction<ClaudeMessage[]>[] = [];
  const state = { rows: initial, deferred: false, expanded: { manual: true } as Record<string, boolean> };
  const commit = () => {
    for (const update of queue.splice(0)) {
      state.rows = typeof update === 'function' ? update(state.rows) : update;
    }
  };
  vi.stubGlobal('sendToJava', (line: string) => events.push(line));
  vi.stubGlobal('__cancelPendingUpdateMessages', () => {
    events.push('cancel');
    window.__pendingUpdateJson = null;
    window.__pendingUpdateSequence = null;
    window.__pendingUpdateTimer = null;
  });
  vi.stubGlobal('__flushPendingUpdateMessages', () => events.push('flush'));
  const options = {
    ...refs,
    currentProviderRef: { current: provider },
    captureStreamingAssistantPatch: () => {
      events.push('capture');
      return refs.captureStreamingAssistantPatch();
    },
    setMessages: (update: SetStateAction<ClaudeMessage[]>) => {
      events.push(`messages:${refs.streamingTurnIdRef.current}:${refs.streamingContentRef.current}`);
      queue.push(update);
      if (!state.deferred) commit();
    },
    setExpandedThinking: (update: (keys: Record<string, boolean>) => Record<string, boolean>) => {
      events.push('collapse');
      state.expanded = update(state.expanded);
    },
    setStreamingActive: (value: boolean) => events.push(`active:${value}`),
    setLoading: (value: boolean) => events.push(`loading:${value}`),
    setLoadingStartTime: (value: number | null) => events.push(`since:${value}`),
    setIsThinking: (value: boolean) => events.push(`thinking:${value}`),
    steerCallbacksRef: { current: { settleUnsettledAtStreamEnd: () => events.push('settle') } },
    resetSteerCapabilities: () => events.push('reset'),
  };
  const callbacks = options as unknown as UseWindowCallbacksOptions;
  const dispose = registerStreamingCallbacks(callbacks, () => events.push('inter'));
  return { state, refs, events, queue, commit, dispose, unmount: hook.unmount, options: callbacks };
}

it('freezes the ended patch and keys before a deferred commit overlaps the next turn', () => {
  const { refs, state, events, queue, commit } = register();
  window.onStreamStart!();
  refs.autoExpandedThinkingKeysRef.current.add('automatic');
  window.onThinkingDelta!('prior reasoning');
  window.onContentDelta!('first');
  vi.advanceTimersByTime(9);
  state.deferred = true;
  events.length = 0;
  window.onStreamEnd!('12');
  window.onStreamEnd!(12);
  window.onContentDelta!('late');
  expect(events).toEqual([
    'capture', completed, 'cancel', 'messages:-1:', 'collapse', 'active:false', 'inter',
    'loading:false', 'since:null', 'thinking:false', 'settle',
  ]);
  expect(queue).toHaveLength(1);
  expect(state.expanded).toEqual({ manual: true, automatic: false });
  expect(vi.getTimerCount()).toBe(0);
  window.onStreamStart!();
  window.onContentDelta!('next');
  window.onStreamEnd!(11);
  vi.advanceTimersByTime(16);
  commit();
  expect(state.rows).toMatchObject([
    { __turnId: 1, isStreaming: false, durationMs: 9, content: 'first' },
    { __turnId: 2, isStreaming: true, content: 'next' },
  ]);
  expect(JSON.stringify(state.rows[0].raw)).toContain('prior reasoning');
  expect(refs.streamingTurnIdRef.current).toBe(2);
  expect(refs.streamingMessageIndexRef.current).toBe(1);
  expect(refs.streamingContentRef.current).toBe('next');
});

it('merges pending tool results and denies missing results in one delayed update', () => {
  const { state, events, queue, commit } = register();
  window.onStreamStart!();
  const assistant = {
    type: 'assistant', content: 'answer',
    raw: { content: ['a', 'b'].map(id => ({ type: 'tool_use', id, name: 'bash', input: {} })) },
  };
  const result = {
    type: 'user', content: '[tool_result]',
    raw: { message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } },
  };
  window.__pendingUpdateJson = JSON.stringify([assistant, result, result]);
  window.__pendingUpdateSequence = 19;
  state.deferred = true;
  const prior = state.rows;
  const timestamp = new Date().toISOString();
  events.length = 0;
  window.onPermissionDenied!();
  expect(events).toEqual([]);
  window.onStreamEnd!(18);
  expect(queue).toHaveLength(1);
  expect(window.__minAcceptedUpdateSequence).toBe(19);
  expect(window.__deniedToolIds?.size).toBe(0);
  vi.advanceTimersByTime(200);
  commit();
  expect(prior).toMatchObject([{ isStreaming: true, content: '' }]);
  expect(state.rows).toMatchObject([{ content: 'answer', isStreaming: false }, { ...result, timestamp }]);
  expect([...window.__deniedToolIds!]).toEqual(['b']);
});

it('waits for the structural batch, then coalesces deltas on each render clock', () => {
  const { refs, events, state } = register();
  window.onStreamStart!();
  events.length = 0;
  window.__pendingUpdateJson = '[]';
  window.onContentDelta!('a');
  window.onThinkingDelta!('b');
  vi.advanceTimersByTime(100);
  expect(events).toEqual([]);
  expect(window.__streamingDeltaRenderDeferred).toBe(true);
  window.__pendingUpdateJson = null;
  window.__flushDeferredStreamingRenders!();
  window.__flushDeferredStreamingRenders!();
  vi.advanceTimersByTime(15);
  expect(events).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(events).toEqual(['messages:1:a', 'messages:1:a']);
  window.onContentDelta!('c');
  window.onContentDelta!('d');
  vi.advanceTimersByTime(32);
  expect(state.rows[0].content).toBe('a');
  vi.advanceTimersByTime(1);
  expect(state.rows[0].content).toBe('acd');
  expect(refs.lastContentUpdateRef.current - refs.lastThinkingUpdateRef.current).toBe(33);
});

it('keeps the boundary patch when a queued render commits after compaction', () => {
  const { state, commit, queue } = register();
  window.onStreamStart!();
  state.deferred = true;
  window.onContentDelta!('before');
  vi.advanceTimersByTime(16);
  window.onCompactionBoundary!();
  window.onContentDelta!('after');
  // Replaying a transition scheduled for the previous segment is a no-op.
  const queuedRender = queue[0];
  if (typeof queuedRender !== 'function') throw new Error('Expected a deferred render');
  expect(queuedRender(state.rows)).toBe(state.rows);
  commit();
  expect(state.rows).toMatchObject([{ content: 'before', __compactClosed: true, isStreaming: false }]);
  window.onStreamEnd!(3);
  commit();
  expect(state.rows).toMatchObject([
    { content: 'before', __compactClosed: true, __turnId: 1 },
    { content: 'after', durationMs: 16, __turnId: 1, isStreaming: false },
  ]);
});

it('keeps replay timeout and sequence ownership local to the current registration', () => {
  const first = register();
  window.onStreamStart!('replay', '{}', 80, 'old');
  const oldEnd = window.onStreamEnd!;
  const second = register();
  window.onStreamStart!('replay', '{"content":"base"}', 7, 'new');
  first.dispose();
  oldEnd(79);
  expect(first.refs.isStreamingRef.current).toBe(true);
  window.onContentDelta!('+delta');
  window.onStreamEnd!(6);
  vi.advanceTimersByTime(4999);
  expect(second.refs.replaySnapshotStateRef.current).toBe('waiting');
  vi.advanceTimersByTime(1);
  expect(first.refs.replaySnapshotStateRef.current).toBe('waiting');
  expect(second.refs.replaySnapshotStateRef.current).toBe('timedOut');
  expect(second.state.rows).toEqual([]);
  vi.advanceTimersByTime(16);
  expect(second.state.rows).toMatchObject([{ content: 'base+delta', isStreaming: true }]);
  window.onStreamEnd!(7);
  expect(second.state.rows).toMatchObject([{ content: 'base+delta', isStreaming: false, durationMs: 5016 }]);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not reuse the stream ID or the closed sequence of a previous mount', () => {
  const first = register();
  window.onStreamStart!(false, undefined, undefined, 'shared');
  window.onContentDelta!('old transcript');
  window.onStreamEnd!(40);
  first.dispose();
  first.unmount();

  const previous = first.state.rows[0];
  const second = register('claude', [previous]);
  second.refs.turnIdCounterRef.current = 1;
  window.onStreamStart!('replay', '{"content":"new transcript"}', 5, 'shared');
  expect(second.state.rows[0]).toBe(previous);
  expect(previous.isStreaming).toBe(false);
  window.onStreamEnd!(5);
  expect(second.refs.isStreamingRef.current).toBe(false);
  expect(second.state.rows[0]).toBe(previous);
  expect(second.state.rows[1]).toMatchObject({ content: 'new transcript', __turnId: 2, isStreaming: false });
  expect(second.events.filter(event => event === completed)).toHaveLength(1);
});

it('resets the watchdog only for live activity and respects a pending dispatch', () => {
  const { refs, events } = register('codex');
  window.onStreamStart!();
  vi.advanceTimersByTime(55000);
  window.onStreamingHeartbeat!();
  vi.advanceTimersByTime(59999);
  expect(refs.isStreamingRef.current).toBe(true);
  markPendingStreamStart('fresh');
  events.length = 0;
  vi.advanceTimersByTime(1);
  expect(refs.isStreamingRef.current).toBe(false);
  expect(events).toEqual(['flush', completed, 'cancel', 'messages:-1:', 'active:false', 'inter']);
  expect(window.__pendingStreamClientMessageId).toBe('fresh');
  vi.advanceTimersByTime(7999);
  expect(events.at(-1)).toBe('sync_loading_state:');
  events.length = 0;
  window.onStreamStart!();
  window.onStreamEnd!(22);
  expect(events.slice(-5)).toEqual(['loading:false', 'since:null', 'thinking:false', 'settle', 'reset']);
});

it.each(['preparing', 'accepted'])('gates terminal callbacks while a session swap is %s', phase => {
  const { events, refs } = register();
  window.onStreamStart!();
  window.onContentDelta!('old');
  prepareSessionTransition('next', () => {}, 'swap');
  window.__sessionTransitioning = true;
  if (phase === 'accepted') expect(commitPendingSessionTransition('swap')).toBe(true);
  events.length = 0;
  window.onStreamStart!();
  window.onContentDelta!('ignored');
  window.onThinkingDelta!('ignored');
  window.onCompactionBoundary!();
  window.onStreamEnd!(3);
  if (phase === 'accepted') {
    expect(events).toEqual([]);
    expect(refs.streamingContentRef.current).toBe('old');
    expect(refs.streamingThinkingRef.current).toBe('');
    expect(window.__minAcceptedUpdateSequence).toBeUndefined();
  } else {
    expect(events.at(-1)).toBe('settle');
    expect(refs.isStreamingRef.current).toBe(false);
    expect(window.__minAcceptedUpdateSequence).toBe(3);
  }
});

it('settles an interrupted Claude tool even without a streaming bubble', () => {
  const { events, state } = register('claude', [{
    type: 'assistant', raw: { content: [{ type: 'tool_use', id: 'pending', name: 'bash', input: {} }] },
  }]);
  const prior = state.rows;
  window.onStreamEnd!(1);
  window.onStreamEnd!('1');
  expect(state.rows).not.toBe(prior);
  expect(state.rows[0]).toBe(prior[0]);
  expect([...window.__deniedToolIds!]).toEqual(['pending']);
  expect(events).toEqual(['messages:-1:', 'settle', 'inter']);
});

it('flushes an unstreamed Codex terminal without overwriting the transcript', () => {
  const { events, queue } = register('codex');
  window.onStreamEnd!(8);
  window.onStreamEnd!('8');
  expect(queue).toHaveLength(0);
  expect(events).toEqual([
    'flush', completed, 'cancel', 'inter', 'active:false', 'loading:false', 'since:null', 'thinking:false',
  ]);
  expect(window.__minAcceptedUpdateSequence).toBe(8);
});

it.each([
  { first: 30, second: '30' },
  { first: undefined, second: -1 },
  { first: -1, second: undefined },
  { first: 0, second: 0 },
  { first: 30, second: -1 },
])('sends one Codex completion for $first followed by $second', ({ first, second }) => {
  const { state, events } = register('codex');
  window.onStreamStart!();
  const turnUsage = { input_tokens: 19, output_tokens: 7 };
  window.__pendingUpdateJson = JSON.stringify([{
    type: 'assistant', content: 'done',
    raw: { turnUsage, content: [{ type: 'tool_use', id: 'unresolved', name: 'bash', input: {} }] },
  }]);
  events.length = 0;
  window.onStreamEnd!(first);
  const finalized = state.rows;
  expect(window.__streamEndProcessedTurnId).toBe(1);
  expect([...window.__deniedToolIds!]).toEqual(['unresolved']);
  expect(state.rows).toMatchObject([{ content: 'done', isStreaming: false, __turnId: 1 }]);

  // A late stop or alarm can still run minimal cleanup after the refs clear.
  window.onStreamEnd!(second);
  expect(state.rows).toBe(finalized);
  expect(state.rows[0].raw).toMatchObject({ turnUsage });
  expect(events.filter(event => event === completed)).toHaveLength(1);
  expect(events.filter(event => event.startsWith('messages:'))).toHaveLength(1);
  expect(events.filter(event => event === 'settle')).toHaveLength(1);
  expect(events.filter(event => event === 'reset')).toHaveLength(1);
});

it.each(['claude', 'codex'])('checks the %s stream owner before consuming a terminal sequence or pending snapshot', (provider) => {
  const { refs, events, state } = register(provider);
  window.onStreamStart!(false, undefined, undefined, '21');
  window.onContentDelta!('first');
  window.onStreamEnd!();
  window.onStreamStart!(false, undefined, undefined, '22');
  window.onContentDelta!('second');
  const active = state.rows;
  const pending = JSON.stringify([{ type: 'assistant', content: 'second' }]);
  window.__pendingUpdateJson = pending;
  events.length = 0;
  for (const sequence of [undefined, 0, '-1', '99']) {
    window.onStreamEnd!(sequence, '21');
    window.onStreamEnd!(sequence, '0');
    expect(refs.isStreamingRef.current).toBe(true);
    expect(refs.streamingContentRef.current).toBe('second');
    expect(window.__pendingUpdateJson).toBe(pending);
    expect(state.rows).toBe(active);
    expect(events).toEqual([]);
  }

  window.onStreamEnd!('12', '22');
  expect(window.__minAcceptedUpdateSequence).toBe(12);
  expect(refs.isStreamingRef.current).toBe(false);
  expect(events.filter(event => event === completed)).toHaveLength(1);
  expect(state.rows.at(-1)).toMatchObject({ content: 'second', isStreaming: false });
});

it.each([undefined, 0, -1])('keeps legacy stop %s valid when the host only identifies stream starts', sequence => {
  const { refs, events } = register('codex');
  window.onStreamStart!(false, undefined, undefined, '31');
  window.onStreamEnd!(sequence);
  expect(refs.isStreamingRef.current).toBe(false);
  expect(events.filter(event => event === completed)).toHaveLength(1);
});

it.each([true, false])('retires a stopped Codex row before the next startup fails (active ref %s)', active => {
  const { refs, events, state } = register('codex');
  window.onStreamStart!(false, undefined, undefined, '21');
  window.__pendingUpdateJson = JSON.stringify([{
    type: 'assistant', content: 'partial',
    raw: { content: [{ type: 'tool_use', id: 'stopped', name: 'bash', input: {} }] },
  }]);
  // Native Stop can clear isStreamingRef while leaving a live turn stamp.
  refs.isStreamingRef.current = active;
  markPendingStreamStart('queued');
  events.length = 0;
  window.onStreamEnd!(-1, '21');
  expect(refs.streamingTurnIdRef.current).toBe(-1);
  expect(refs.isStreamingRef.current).toBe(false);
  expect([...window.__deniedToolIds!]).toEqual(['stopped']);
  expect(state.rows).toMatchObject([{ content: 'partial', isStreaming: false, __turnId: 1 }]);
  expect(window.__pendingStreamClientMessageId).toBe('queued');
  expect(events).not.toContain('loading:false');

  // The startup's own terminal does not finish the stopped message twice.
  const stopped = state.rows;
  clearPendingStreamStart();
  window.onStreamEnd!(-1, '0');
  expect(state.rows).toBe(stopped);
  expect(events.filter(event => event === 'loading:false')).toHaveLength(1);
  expect(events.filter(event => event.startsWith('messages:'))).toHaveLength(1);
});

it.each(['codex', 'gemini', 'grok'])('keeps one completion per %s stream across late final snapshots', provider => {
  const { events, state } = register(provider);
  for (const turn of [1, 2]) {
    const id = String(40 + turn);
    window.onStreamStart!(false, undefined, undefined, id);
    window.onContentDelta!(`answer ${turn}`);
    window.onStreamEnd!();
    const ended = state.rows;
    window.onStreamEnd!(turn * 10, id);
    window.onStreamEnd!(-1);
    expect(window.__minAcceptedUpdateSequence).toBe(turn * 10);
    expect(events.filter(event => event === completed)).toHaveLength(turn);
    expect(state.rows).toBe(ended);
    expect(state.rows).toHaveLength(turn);
    expect(state.rows.at(-1)).toMatchObject({ content: `answer ${turn}`, isStreaming: false, __turnId: turn });
  }
});

it('allows independent unstreamed completions when a later request fails during startup', () => {
  const { events, options } = register('codex');
  registerMessageStatus(options);
  window.onStreamStart!(false, undefined, undefined, '41');
  window.onStreamEnd!();
  window.showLoading!('false');
  window.onStreamEnd!(-1, '41');
  expect(events.filter(event => event === completed)).toHaveLength(1);

  window.showLoading!('true');
  window.onStreamEnd!(-1, '41');
  expect(events.filter(event => event === completed)).toHaveLength(1);
  window.onStreamEnd!(-1, '0');
  window.onStreamEnd!();
  expect(events.filter(event => event === completed)).toHaveLength(2);

  window.showLoading!(true);
  window.onStreamEnd!(0);
  window.onStreamEnd!(-1);
  expect(events.filter(event => event === completed)).toHaveLength(3);
});

it('keeps separately numbered unstreamed replies from older hosts independent', () => {
  const { events } = register('codex');
  for (const sequence of [1, 2]) {
    window.onStreamEnd!(sequence);
    window.onStreamEnd!(sequence);
    window.onStreamEnd!(-1);
    expect(events.filter(event => event === completed)).toHaveLength(sequence);
  }
});

it('forgets a previous completion when the transcript is cleared', () => {
  const { events, options } = register('codex');
  window.onStreamEnd!();
  const reset = buildResetTransientUiState({ ...options, clearToasts: vi.fn(), setStatus: vi.fn() });
  reset();
  window.onStreamEnd!();
  expect(events.filter(event => event === completed)).toHaveLength(2);
});

it.each([undefined, '0'])('records the late sequence of a stopped stream before unstreamed replies (%s)', owner => {
  const { events } = register('codex');
  window.onStreamStart!(false, undefined, undefined, '41');
  window.onStreamEnd!();
  window.onStreamEnd!(10, '41');
  expect(events.filter(event => event === completed)).toHaveLength(1);
  for (const [index, sequence] of [11, 12].entries()) {
    window.onStreamEnd!(sequence, owner);
    window.onStreamEnd!(-1);
    expect(events.filter(event => event === completed)).toHaveLength(index + 2);
  }
});

it('recognizes startup failure after a stopped stream when loading updates coalesce', () => {
  const { events } = register('codex');
  window.onStreamStart!(false, undefined, undefined, '41');
  window.onStreamEnd!(-1, '41');
  window.onStreamEnd!(-1, '0');
  window.onStreamEnd!();
  expect(events.filter(event => event === completed)).toHaveLength(2);
});
