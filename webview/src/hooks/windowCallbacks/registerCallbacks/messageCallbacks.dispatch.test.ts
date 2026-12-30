import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ClaudeMessage } from '../../../types';
import { prepareSessionTransition, finishSessionTransition } from '../../../utils/sessionTransitionState';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { ReplaySnapshotState } from '../../useStreamingMessages';
import { registerMessageCallbacks } from './messageCallbacks';

const ref = <T,>(current: T) => ({ current });
const prompt = (content: string): ClaudeMessage => ({ type: 'user', content, timestamp: '2026-11-01T12:00:00Z' });
const answer = (content: string): ClaudeMessage => ({ type: 'assistant', content, timestamp: '2026-11-01T12:00:01Z' });

function register(initial: ClaudeMessage[] = [], defer = false) {
  let rows = initial;
  const log: string[] = [];
  const queue: Array<React.SetStateAction<ClaudeMessage[]>> = [];
  const patch = vi.fn((row: ClaudeMessage) => row);
  const replay = ref<ReplaySnapshotState>(null);
  const streaming = ref(false);
  const turn = ref(7);
  const streamingIndex = ref(-1);
  const provider = ref('claude');

  function commit() {
    for (const update of queue.splice(0)) {
      rows = typeof update === 'function' ? update(rows) : update;
      log.push('rows ' + rows.map(row => row.content).join('/'));
    }
  }

  const options = {
    currentSessionIdRef: ref('session'),
    currentProviderRef: provider,
    replaySnapshotStateRef: replay,
    isStreamingRef: streaming,
    streamingTurnIdRef: turn,
    streamingMessageIndexRef: streamingIndex,
    streamingContentRef: ref(''),
    streamingThinkingRef: ref(''),
    turnIdCounterRef: ref(7),
    setMessages: (update: React.SetStateAction<ClaudeMessage[]>) => {
      queue.push(update);
      if (!defer) commit();
    },
    findLastAssistantIndex: (list: ClaudeMessage[]) =>
      list.reduce((last, row, i) => row.type === 'assistant' ? i : last, -1),
    extractRawBlocks: () => [],
    patchAssistantForStreaming: patch,
    setStatus: (text: string) => log.push('status ' + text),
    addToast: (text: string) => log.push('toast ' + text),
    suppressNextStatusToastRef: ref(false),
    closeContextUsageDialog: () => log.push('close'),
    setHistoryData: vi.fn(),
  } as unknown as UseWindowCallbacksOptions;
  registerMessageCallbacks(options, () => log.push('reset'), epoch => log.push('render ' + epoch));
  return { rows: () => rows, commit, log, streaming, turn, streamingIndex, patch, replay, options, provider };
}

beforeEach(() => {
  vi.useFakeTimers();
  window.__minAcceptedUpdateSequence = 0;
  window.__previousTurnSequence = undefined;
  window.__sessionTransitioning = false;
  window.__deferredTransitionUpdateMessages = null;
  window.__messageBaseIndex = 0;
  window.__prependedHistoryMessageCount = 0;
  window.__historySurfaceRefreshEpoch = 0;
  window.__lastAcceptedMessageCount = undefined;
  window.__pendingHistoryRefreshMessageCount = undefined;
});

afterEach(() => {
  window.__cancelPendingUpdateMessages?.();
  finishSessionTransition();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('keeps the first timer deadline while accepting a same-sequence correction and ignoring an older clear', () => {
  const state = register();
  state.streaming.current = true;
  window.updateMessages!(JSON.stringify([prompt('first')]), 6);
  vi.advanceTimersByTime(9);
  window.updateMessages!(JSON.stringify([prompt('corrected')]), '6');
  window.updateMessages!(JSON.stringify([prompt('older')]), 5);
  window.clearMessages!(5);
  vi.advanceTimersByTime(6);
  expect(state.log).toEqual([]);
  vi.advanceTimersByTime(1);
  expect(state.log).toEqual(['rows corrected']);
  expect(window.__minAcceptedUpdateSequence).toBe(6);
  expect(window.__pendingUpdateTimer).toBeNull();
});

it('cancels the old timer and consumes the pending startup payload in registration order', () => {
  const old = register();
  old.streaming.current = true;
  // The old sequence must beat the new barrier so the stale check cannot mask a leaked timer.
  window.updateMessages!(JSON.stringify([prompt('outgoing')]), 15);
  window.__pendingUpdateMessages = { json: JSON.stringify([prompt('restored')]), sequence: 14 };
  window.__pendingStatusText = 'ready';
  window.__pendingSummaryText = 'summary';
  window.__pendingHistoryLoadComplete = { expectedMessageCount: 1 };
  const next = register();
  vi.advanceTimersByTime(16);
  expect(old.log).toEqual([]);
  expect(next.log).toEqual([
    'rows restored', 'status ready', 'toast ready', 'status summary', 'rows restored', 'render 1',
  ]);
  expect(window.__pendingUpdateMessages).toBeUndefined();
  expect(window.__pendingHistoryLoadComplete).toBeUndefined();
  expect(window.__pendingUpdateTimer).toBeNull();
});

it.each(['older', 'bad base', 'same sequence'])('flushes the baseline and resumes deltas before a %s tail', kind => {
  const state = register();
  state.streaming.current = true;
  vi.stubGlobal('__flushDeferredStreamingRenders', () => state.log.push('delta'));
  window.updateMessages!(JSON.stringify([prompt('base')]), 10);
  window.updateMessageTail!(JSON.stringify([answer('tail')]), kind === 'bad base' ? -1 : 1,
    kind === 'older' ? 9 : 10);
  vi.advanceTimersByTime(16);
  const expected = ['rows base', 'delta'];
  if (kind === 'same sequence') expected.push('rows base/tail');
  expect(state.log).toEqual(expected);
  expect(window.__minAcceptedUpdateSequence).toBe(10);
});

it('rechecks a timer during a switch and releases its latest eligible snapshot only after clear', () => {
  const state = register();
  state.streaming.current = true;
  window.updateMessages!(JSON.stringify([prompt('restored')]), 22);
  prepareSessionTransition('target', () => state.log.push('accepted'), 'switch-1');
  window.__sessionTransitioning = true;
  vi.advanceTimersByTime(16);
  state.streaming.current = false;
  expect(window.__deferredTransitionUpdateMessages?.sequence).toBe(22);
  window.updateMessages!(JSON.stringify([prompt('preview')]), 21);
  window.historyLoadComplete!(1, 'switch-1');
  window.clearMessages!(22, 'wrong-token');
  expect(state.log).toEqual([]);
  window.clearMessages!(22, 'switch-1');
  expect(state.log).toEqual(['accepted', 'close', 'rows ', 'rows restored', 'rows restored', 'render 2']);
  expect(window.__deferredTransitionUpdateMessages).toBeNull();
  expect(window.__sessionTransitioning).toBe(false);
  window.updateMessages!(JSON.stringify([prompt('stale')]), 21);
  expect(state.rows()).toEqual([prompt('restored')]);
});

it.each(['full', 'tail'])('stamps a deferred %s with its dispatch turn without using the new live patch', transport => {
  const state = register([prompt('base')], true);
  state.streaming.current = true;
  if (transport === 'full') {
    window.updateMessages!(JSON.stringify([prompt('base'), answer('old')]), 1);
    window.__flushPendingUpdateMessages!();
  } else {
    window.updateMessageTail!(JSON.stringify([answer('old')]), 1, 1);
  }
  state.turn.current = 8;
  state.commit();
  expect(state.rows()).toMatchObject([prompt('base'), { content: 'old', __turnId: 7 }]);
  expect(state.patch).not.toHaveBeenCalled();
  expect(state.streamingIndex.current).toBe(-1);
});

it('retains the continuation and closed duration when a replay is committed after the active turn changes', () => {
  const closed = { ...answer('before'), __compactClosed: true, __turnId: 5, durationMs: 41 };
  const state = register([prompt('base'), closed, { ...answer('after'), __turnId: 5 }], true);
  state.replay.current = {
    sequence: 11, closed: true, turnId: 5, durationMs: 12,
    patchAssistant: row => ({ ...row, content: 'frozen' }),
  };
  window.updateMessages!(JSON.stringify([prompt('base'), answer('original')]), 11);
  expect(state.replay.current).toBeNull();
  state.turn.current = 8;
  state.streaming.current = true;
  state.commit();
  expect(state.rows()).toMatchObject([prompt('base'), {
    content: 'frozen', __turnId: 5, __compactClosed: true, isStreaming: false, durationMs: 41,
  }, { content: 'after', __turnId: 5 }]);
});

it('uses backend counts for a delayed refresh and splice while retaining prepended rows', () => {
  const archived = prompt('archived');
  const state = register([archived]);
  window.__prependedHistoryMessageCount = 1;
  window.historyLoadComplete!('2');
  const pageRow = state.rows()[0];
  window.updateMessages!(JSON.stringify([prompt('active')]), 2);
  expect(window.__pendingHistoryRefreshMessageCount).toBe(2);
  window.updateMessages!(JSON.stringify([prompt('active'), answer('first')]), 3);
  expect(state.log.at(-1)).toBe('render 1');
  expect(window.__pendingHistoryRefreshMessageCount).toBeUndefined();
  window.updateMessageTail!(JSON.stringify([answer('revised')]), 1, 4);
  expect(state.rows().map(row => row.content)).toEqual(['archived', 'active', 'revised']);
  expect(state.rows()[0]).toBe(pageRow);
  const previous = state.rows();
  window.updateMessageTail!(JSON.stringify([answer('gap')]), 4, 5);
  expect(state.rows()).toBe(previous);
});

it('keeps an equal sequence valid inside one turn and retires it once the next turn claims the page', () => {
  const state = register();
  window.updateMessages!(JSON.stringify([prompt('initial')]), 17);
  window.updateMessages!(JSON.stringify([prompt('corrected')]), 17);
  window.__previousTurnSequence = 17;
  window.updateMessages!(JSON.stringify([prompt('old')]), 17);
  window.updateMessageTail!(JSON.stringify([answer('stale')]), 1, 17);
  expect(state.log).toEqual(['rows initial', 'rows corrected']);
});

it('retains two sends with separate files through repeated shorter confirmations of the same text', () => {
  const send = (id: string, fileName: string): ClaudeMessage => ({
    ...prompt('read'),
    raw: { clientMessageId: id, message: { content: [
      { type: 'attachment', fileName, mediaType: 'text/plain' }, { type: 'text', text: 'read' },
    ] } },
  });
  const first = send('one', 'first.txt');
  const second = { ...send('two', 'second.txt'), isOptimistic: true };
  const reply = answer('done');
  const state = register([first, reply, second]);
  const confirmation = JSON.stringify([{ ...prompt('read'), raw: {
    clientMessageId: 'one', message: { content: [{ type: 'text', text: 'read' }] },
  } }, reply]);
  for (const sequence of [1, 1, 2]) {
    window.updateMessages!(confirmation, sequence);
    expect(state.rows()).toEqual([first, reply, second]);
  }
});

it.each(['full', 'tail'])('uses the captured Claude segment for a %s even after the live buffer advances', transport => {
  const state = register([prompt('base')], true);
  state.streaming.current = true;
  const content = state.options.streamingContentRef;
  content.current = 'first segment';
  state.options.captureStreamingAssistantPatch = () => {
    const frozen = content.current;
    return row => ({ ...row, content: frozen });
  };
  if (transport === 'full') {
    window.updateMessages!(JSON.stringify([prompt('base'), answer('old')]), 1);
    window.__flushPendingUpdateMessages!();
  } else {
    window.updateMessageTail!(JSON.stringify([answer('old')]), 1, 1);
  }
  content.current = 'next segment';
  state.commit();
  expect(state.rows()).toMatchObject([prompt('base'), { content: 'first segment', __turnId: 7 }]);
  expect(state.streamingIndex.current).toBe(1);
  expect(state.patch).not.toHaveBeenCalled();
});

it('scopes patchMessageUuid to the matching clientMessageId even when a newer prompt shares text', () => {
  const first: ClaudeMessage = { type: 'user', content: 'continue', raw: { clientMessageId: 'cm-1' } };
  const second: ClaudeMessage = {
    type: 'user', content: 'continue', isOptimistic: true, raw: { clientMessageId: 'cm-2' },
  };
  const state = register([first, answer('r1'), second]);
  window.patchMessageUuid?.('continue', 'uuid-1', 'cm-1');
  expect(state.rows()[0].raw).toEqual({ clientMessageId: 'cm-1', uuid: 'uuid-1' });
  expect(state.rows()[2]).toBe(second);

  // Also matches when reference expansion rewrote the display text after send.
  window.patchMessageUuid?.('expanded content', 'uuid-2', 'cm-2');
  expect(state.rows()[2].raw).toEqual({ clientMessageId: 'cm-2', uuid: 'uuid-2' });
});

function mockBridge() {
  const sendToJava = vi.fn(() => true);
  vi.stubGlobal('sendToJava', sendToJava);
  return sendToJava;
}

const blockRow = (content: string, ...blocks: unknown[]) => ({
  ...answer(content), raw: { message: { content: blocks } },
});

it('rebuilds consecutive Claude block suffixes using the last backend row before React commits', () => {
  const archived = prompt('older');
  const state = register([archived], true);
  window.__prependedHistoryMessageCount = 1;
  state.streaming.current = true;
  const thought = { type: 'thinking', thinking: 'closed' };
  const tool = { type: 'tool_use', id: 't1', name: 'Read' };
  const result = prompt('[tool_result]');
  window.updateMessages!(JSON.stringify([prompt('question'), blockRow('one', thought)]), 1);
  window.updateClaudeBlocks!(JSON.stringify([blockRow(' two', tool), result]), '2', '2', '1', '1', '1', '3');
  window.updateMessageTail!(JSON.stringify([result]), 3, 3);
  const revised = { ...tool, name: 'Write' };
  window.updateClaudeBlocks!(JSON.stringify([blockRow('', revised)]), 4, 4, 3, 1, 1, 7);
  window.updateClaudeBlocks!(JSON.stringify([blockRow('wrong')]), 4, 2, 1, 1, 0, 0);
  state.commit();
  expect(state.rows()).toMatchObject([
    archived, prompt('question'), { ...blockRow('one two', thought, revised), __turnId: 7 }, result, result,
  ]);
  expect(window.__minAcceptedUpdateSequence).toBe(4);
});

it('ignores Claude block updates that arrive after stream end', () => {
  const sendToJava = mockBridge();
  const state = register();
  state.streaming.current = true;
  const thought = { type: 'thinking', thinking: 'closed' };
  const tool = { type: 'tool_use', id: 't1' };
  const full = JSON.stringify([prompt('question'), blockRow('', thought)]);
  const patch = JSON.stringify([blockRow('', tool)]);
  window.updateMessages!(full, 10);
  window.__flushPendingUpdateMessages!();
  state.streaming.current = false;
  window.updateClaudeBlocks!(patch, 2, 12, 10, 1, 1, 0);
  expect(sendToJava).not.toHaveBeenCalled();
  expect(state.rows()[1]).toMatchObject(blockRow('', thought));
  expect(window.__minAcceptedUpdateSequence).toBe(10);
});

it('commits valid Claude updates queued before a missing block sequence', async () => {
  const sendToJava = mockBridge();
  const state = register([], true);
  state.streaming.current = true;
  const first = { type: 'tool_use', id: 'first' };
  const second = { type: 'tool_use', id: 'second' };
  window.updateMessages!(JSON.stringify([prompt('question'), blockRow('', first)]), 10);
  window.updateClaudeBlocks!(JSON.stringify([blockRow('', second)]), 2, 11, 10, 1, 1, 0);
  window.updateClaudeBlocks!(JSON.stringify([blockRow('gap')]), 2, 13, 12, 1, 2, 0);
  window.updateMessageTail!(JSON.stringify([prompt('dependent')]), 2, 14);
  state.commit();
  await Promise.resolve();
  expect(state.rows()).toMatchObject([prompt('question'), blockRow('', first, second)]);
  expect(sendToJava).toHaveBeenCalledExactlyOnceWith('request_transcript_replay:');
});

it('requests a single replay when a Claude block prefix is missing and resumes on a new baseline', async () => {
  const sendToJava = mockBridge();
  const state = register();
  state.streaming.current = true;
  const thought = { type: 'thinking', thinking: 'preserved' };
  const tool = { type: 'tool_use', id: 't1' };
  const full = JSON.stringify([prompt('question'), blockRow('', thought)]);
  const patch = JSON.stringify([blockRow('', tool)]);
  window.updateMessages!(full, 10);
  window.updateClaudeBlocks!(patch, 2, 12, 11, 1, 1, 0);
  window.updateClaudeBlocks!(patch, 2, 13, 12, 1, 1, 0);
  await Promise.resolve();
  expect(sendToJava).toHaveBeenCalledExactlyOnceWith('request_transcript_replay:');
  expect(state.rows()[1]).toMatchObject(blockRow('', thought));
  window.updateMessages!(full, 14);
  window.updateClaudeBlocks!(patch, 2, 15, 14, 1, 1, 0);
  expect(state.rows()[1]).toMatchObject(blockRow('', thought, tool));
});

it('counts only backend rows when a steer bubble precedes the patched assistant', () => {
  const state = register();
  state.streaming.current = true;
  const thought = { type: 'thinking', thinking: 'closed' };
  window.updateMessages!(JSON.stringify([prompt('question'), blockRow('', thought)]), 10);
  window.__flushPendingUpdateMessages!();
  const steer = { ...prompt('steer'), steerId: 'local', steered: true };
  state.options.setMessages(([first, second]) => [first, steer, second]);
  const tool = { type: 'tool_use', id: 't1' };
  window.updateClaudeBlocks!(JSON.stringify([blockRow('', tool)]), 2, 11, 10, 1, 1, 0);
  expect(state.rows()).toContainEqual(steer);
  expect(state.rows().find(row => row.type === 'assistant')).toMatchObject(blockRow('', thought, tool));
});

it.each([true, false])('requests one replay when the prefix already includes the send (optimistic=%s)', async isOptimistic => {
  const sendToJava = mockBridge();
  const first = prompt('first');
  const local = { ...prompt('second'), isOptimistic, raw: { clientMessageId: 'cm-2' } };
  const confirmed = { ...prompt('second'), raw: { clientMessageId: 'cm-2', uuid: 'uuid-2' } };
  const initial = [first, answer('folded'), local];
  const state = register(initial);
  // Java counts both assistant rows, so its cut includes the local send in the webview.
  for (const sequence of [10, 11]) {
    window.updateMessageTail!(JSON.stringify([confirmed]), 3, sequence);
    await Promise.resolve();
    expect(state.rows()).toBe(initial);
  }
  expect(sendToJava).toHaveBeenCalledExactlyOnceWith('request_transcript_replay:');

  const restored = [first, answer('part-1'), answer('part-2'), confirmed];
  window.updateMessages!(JSON.stringify(restored), 12);
  expect(state.rows()).toEqual(restored);
});

it('keeps the visible rows until a full snapshot restores the rejected tail baseline', async () => {
  const sendToJava = mockBridge();
  const current = { ...prompt('second'), raw: { clientMessageId: 'cm-2' } };
  const initial = [prompt('first'), answer('folded'), current, answer('live')];
  const state = register(initial, true);
  window.updateMessageTail!(JSON.stringify([current]), 3, 10);
  window.updateMessageTail!(JSON.stringify([answer('revised')]), 4, 11);
  state.commit();
  await Promise.resolve();
  expect(state.rows()).toBe(initial);
  expect(sendToJava).toHaveBeenCalledExactlyOnceWith('request_transcript_replay:');

  const restored = [prompt('first'), answer('a'), answer('b'), current, answer('revised')];
  window.updateMessages!(JSON.stringify(restored), 12);
  window.updateMessageTail!(JSON.stringify([answer('final')]), 4, 13);
  state.commit();
  expect(state.rows()).toEqual([...restored.slice(0, 4), answer('final')]);
});

it('accepts an identity correction in a streaming replay even when the blocks are unchanged', async () => {
  mockBridge();
  const initial = [prompt('first'), answer('live')];
  const state = register(initial);
  state.streaming.current = true;
  window.updateMessageTail!(JSON.stringify([answer('gap')]), 3, 10);
  await Promise.resolve();
  const corrected = { ...initial[0], raw: { uuid: 'restored' } };
  window.updateMessages!(JSON.stringify([corrected, initial[1]]), 11);
  vi.advanceTimersByTime(16);
  expect(state.rows()[0]).toEqual(corrected);
});

it('does not request replay for a deferred tail superseded by a full snapshot', async () => {
  const sendToJava = mockBridge();
  const initial = [prompt('first'), answer('folded'), prompt('second')];
  const state = register(initial, true);
  window.updateMessageTail!(JSON.stringify([answer('gap')]), 4, 10);
  window.updateMessages!(JSON.stringify(initial), 11);
  state.commit();
  await Promise.resolve();
  expect(sendToJava).not.toHaveBeenCalled();

  window.updateMessageTail!(JSON.stringify([answer('another gap')]), 4, 12);
  state.commit();
  await Promise.resolve();
  expect(sendToJava).toHaveBeenCalledExactlyOnceWith('request_transcript_replay:');
});

it('cancels a queued replay on clear and allows the next transcript to request its own replay', async () => {
  const sendToJava = mockBridge();
  const initial = [prompt('first')];
  const state = register(initial);
  window.updateMessageTail!(JSON.stringify([answer('gap')]), 2, 10);
  window.clearMessages!(11);
  await Promise.resolve();
  expect(sendToJava).not.toHaveBeenCalled();

  state.options.setMessages(initial);
  window.updateMessageTail!(JSON.stringify([answer('next gap')]), 2, 12);
  await Promise.resolve();
  expect(sendToJava).toHaveBeenCalledExactlyOnceWith('request_transcript_replay:');
});
