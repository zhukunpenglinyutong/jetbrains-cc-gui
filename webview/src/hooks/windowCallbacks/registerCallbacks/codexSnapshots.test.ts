import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeMessage } from '../../../types';
import { mergeConsecutiveAssistantMessages } from '../../../utils/messageUtils';
import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import { registerMessageCallbacks } from './messageCallbacks';
import { registerStreamingCallbacks } from './streamingCallbacks';

const ref = <T,>(current: T) => ({ current });
const user: ClaudeMessage = { type: 'user', content: 'question', timestamp: '2026-10-03T00:00:00Z' };
const snapshot = (content: string, id = 'final'): ClaudeMessage => ({
  type: 'assistant', content, timestamp: '2026-10-03T00:00:01Z',
  raw: { uuid: id, codexThreadId: 'thread', codexTurnId: 'turn', codexItemId: id, codexSnapshot: true,
    message: { content: [{ type: 'text', text: content }] } },
});

function harness(setMessages?: UseWindowCallbacksOptions['setMessages']) {
  let messages = [user];
  const options = {
    currentProviderRef: ref('codex'), currentSessionIdRef: ref('thread'),
    streamingContentRef: ref(''), streamingThinkingRef: ref(''), isStreamingRef: ref(false),
    streamingMessageIndexRef: ref(-1), streamingTurnIdRef: ref(-1),
    turnIdCounterRef: ref(0), autoExpandedThinkingKeysRef: ref(new Set()),
    lastContentUpdateRef: ref(0), lastThinkingUpdateRef: ref(0),
    contentUpdateTimeoutRef: ref(null), thinkingUpdateTimeoutRef: ref(null),
    setMessages: setMessages ?? ((next: ClaudeMessage[] | ((prev: ClaudeMessage[]) => ClaudeMessage[])) => {
      messages = typeof next === 'function' ? next(messages) : next;
    }),
    findLastAssistantIndex: (list: ClaudeMessage[]) => list.reduce((last, message, index) => message.type === 'assistant' ? index : last, -1),
    extractRawBlocks: (raw: ClaudeMessage['raw']) => typeof raw === 'object' ? raw?.message?.content ?? [] : [],
    patchAssistantForStreaming: (message: ClaudeMessage) => message,
    setStreamingActive: vi.fn(), setLoading: vi.fn(), setLoadingStartTime: vi.fn(), setIsThinking: vi.fn(),
    setExpandedThinking: vi.fn(), addToast: vi.fn(), setStatus: vi.fn(), setHistoryData: vi.fn(),
    getOrCreateStreamingAssistantIndex: () => -1,
  } as unknown as UseWindowCallbacksOptions;
  registerMessageCallbacks(options, vi.fn(), vi.fn());
  registerStreamingCallbacks(options);
  act(() => window.onStreamStart!());
  return { options, getMessages: () => messages };
}

describe('Codex native snapshots at stream end', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.__sessionTransitioning = false;
    window.__minAcceptedUpdateSequence = 0;
    window.__prependedHistoryMessageCount = 0;
    window.__messageBaseIndex = 0;
  });
  afterEach(() => {
    window.__cancelPendingUpdateMessages?.();
    delete window.__flushPendingUpdateMessages;
    if (window.__stallWatchdogInterval != null) clearInterval(window.__stallWatchdogInterval);
    vi.useRealTimers();
  });
  it('replaces the stream placeholder when the only native item is a compaction', () => {
    const state = harness();
    const item = snapshot('', 'compact');
    const compact = { ...item, raw: { ...(typeof item.raw === 'object' && item.raw), isCompactSummary: true } };
    window.updateMessages!(JSON.stringify([user, compact]), 1);
    vi.advanceTimersByTime(16);
    window.onStreamEnd!(1);
    expect(state.getMessages()).toMatchObject([user, { ...compact, isStreaming: false }]);
  });

  it('reuses 1,000 settled turns across 30 revisions of the last native item', () => {
    const state = harness();
    const history = Array.from({ length: 1000 }, (_, i) => [
      { ...user, content: `question ${i}` },
      { ...snapshot(`reply ${i}`, `item-${i}`), durationMs: i },
    ]).flat();
    window.updateMessages!(JSON.stringify([...history, user, { ...snapshot('draft'), durationMs: 123 }]), 1);
    vi.advanceTimersByTime(16);
    const last = history.length + 1;
    // Give the first replacement a full pass to settle any old durations.
    window.updateMessageTail!(JSON.stringify([snapshot('initial')]), last, 2);
    let reads = 0;
    for (const row of state.getMessages().slice(0, last)) {
      const duration = row.durationMs;
      Object.defineProperty(row, 'durationMs', { get() { reads++; return duration; } });
    }
    let rebuilt = 0;
    for (let i = 0; i < 30; i++) {
      const previous = state.getMessages();
      window.updateMessageTail!(JSON.stringify([snapshot(`revision ${i}`)]), last, i + 3);
      const next = state.getMessages();
      for (let j = 0; j < last; j++) if (previous[j] !== next[j]) rebuilt++;
      expect(next).toHaveLength(last + 1);
      expect(next[last]).toMatchObject({ content: `revision ${i}`, durationMs: 123, isStreaming: true });
      expect(previous[last].content).toBe(i ? `revision ${i - 1}` : 'initial');
    }
    expect(rebuilt).toBe(0);
    expect(reads).toBe(0);
  });

  it('keeps the first live item as the streaming index while the final item is revised', () => {
    const state = harness();
    window.updateMessages!(JSON.stringify([user, snapshot('first', 'commentary')]), 1);
    vi.advanceTimersByTime(16);
    window.updateMessageTail!(JSON.stringify([snapshot('initial')]), 2, 2);
    for (const text of ['longer answer', 'corrected', 'x', '']) {
      window.updateMessageTail!(JSON.stringify([snapshot(text)]), 2);
      expect(state.options.streamingMessageIndexRef.current).toBe(1);
      expect(state.options.streamingContentRef.current).toBe(text);
      expect(state.getMessages()[1]).toMatchObject({ content: 'first', isStreaming: false });
      expect(state.getMessages()[2]).toMatchObject({ content: text, isStreaming: true });
    }
  });

  it('reconciles repeated UUIDs when a duration first appears on an already streaming item', () => {
    const state = harness();
    window.updateMessages!(JSON.stringify([user, { ...snapshot('older'), durationMs: 12 }, snapshot('newer')]));
    vi.advanceTimersByTime(16);
    for (const item of [snapshot('a'), snapshot('b'), { ...snapshot('c'), durationMs: 0 }]) {
      window.updateMessageTail!(JSON.stringify([item]), 2);
      expect(state.getMessages()[1].durationMs).toBe(12);
    }
    for (const text of ['d', 'e']) {
      window.updateMessageTail!(JSON.stringify([snapshot(text)]), 2);
      expect(state.getMessages().map(row => row.durationMs)).toEqual([undefined, 0, 0]);
    }
  });

  it('still removes a duplicate tool-only tail after streaming text revisions', () => {
    const state = harness();
    const tool = (id: string): ClaudeMessage => ({ type: 'assistant', content: '', raw: {
      uuid: id, codexSnapshot: true,
      message: { content: [{ type: 'tool_use', id: 'same-call', name: 'Read' }] },
    } });
    window.updateMessages!(JSON.stringify([user, tool('earlier')]));
    vi.advanceTimersByTime(16);
    for (const text of ['initial', 'second', 'third']) {
      window.updateMessageTail!(JSON.stringify([snapshot(text)]), 2);
    }
    window.updateMessageTail!(JSON.stringify([tool('final')]), 2);
    expect(state.getMessages()).toHaveLength(2);
    expect(state.getMessages()[1].raw).toMatchObject({ uuid: 'earlier' });
  });

  it('settles only the former live item when appending another item after a prepended page', () => {
    const state = harness();
    window.updateMessages!(JSON.stringify([user, snapshot('archived', 'earlier'), user, snapshot('working')]));
    vi.advanceTimersByTime(16);
    window.__prependedHistoryMessageCount = 2;
    const previous = state.getMessages();
    window.updateMessageTail!(JSON.stringify([snapshot('done', 'result')]), 2);
    const next = state.getMessages();
    expect(previous[3].isStreaming).toBe(true);
    expect(next[3]).toMatchObject({ content: 'working', isStreaming: false });
    expect(next[4]).toMatchObject({ content: 'done', isStreaming: true });
    expect(next[1]).toBe(previous[1]);
  });

  it('preserves durations by last matching UUID across corrections, replacements and reordering', () => {
    const state = harness();
    const timed = (id: string, durationMs: number) => ({ ...snapshot(id, id), durationMs });
    window.updateMessages!(JSON.stringify([user, timed('one', 1), timed('two', 2), timed('one', 3)]));
    vi.advanceTimersByTime(16);
    window.updateMessageTail!(JSON.stringify([snapshot('new', 'three')]), 3);
    expect(state.getMessages().at(-1)?.durationMs).toBeUndefined();
    window.updateMessageTail!(JSON.stringify([snapshot('second', 'two'), snapshot('first', 'one')]), 1);
    expect(state.getMessages().map(item => item.durationMs)).toEqual([undefined, 2, 3]);
  });

  it('does not inherit a stale duration when a later row with the same UUID has none', () => {
    const state = harness();
    window.updateMessages!(JSON.stringify([user, { ...snapshot('older'), durationMs: 12 }, snapshot('latest')]));
    vi.advanceTimersByTime(16);
    window.updateMessageTail!(JSON.stringify([snapshot('corrected')]), 2);
    expect(state.getMessages().at(-1)?.durationMs).toBeUndefined();
  });

  it.each(['full', 'tail'])('ignores a replay of the previous turn’s final %s during a new turn', kind => {
    const state = harness();
    const old = snapshot('old');
    window.updateMessages!(JSON.stringify([user, old]), 10);
    window.onStreamEnd!(10);
    window.onStreamStart!();
    window.onContentDelta!('new');
    const before = state.getMessages();
    if (kind === 'full') window.updateMessages!(JSON.stringify([user, old]), '10');
    else window.updateMessageTail!(JSON.stringify([old]), 1, 10);
    vi.advanceTimersByTime(16);
    expect(state.options.streamingContentRef.current).toBe('new');
    expect(state.getMessages()).toEqual(before);
    window.updateMessages!(JSON.stringify([user, old, snapshot('new', 'next')]), 11);
    window.onStreamEnd!(11);
    expect(state.getMessages().map(message => message.content)).toEqual(['question', 'old', 'new']);
  });
  it('coalesces by sequence even when an older snapshot arrives last within the frame', () => {
    const state = harness();
    const send = (content: string, sequence?: number) =>
      window.updateMessages!(JSON.stringify([user, snapshot(content)]), sequence);
    send('preview', 8);
    send('done', 9);
    send('longer but superseded preview', 8);
    vi.advanceTimersByTime(16);
    expect(state.getMessages().at(-1)?.content).toBe('done');
    expect(window.__minAcceptedUpdateSequence).toBe(9);
    send('final', 9);
    vi.advanceTimersByTime(16);
    expect(state.getMessages().at(-1)?.content).toBe('final');
    send('legacy first');
    send('legacy second');
    window.onStreamEnd!();
    expect(state.getMessages().at(-1)?.content).toBe('legacy second');
  });
  it('keeps the turn duration on the rendered message when a turn has several native items', () => {
    const state = harness();
    window.updateMessages!(JSON.stringify([user, snapshot('先检查代码', 'commentary'), snapshot('完成', 'final')]));
    vi.advanceTimersByTime(3000);
    window.onStreamEnd!();
    const rendered = mergeConsecutiveAssistantMessages(state.getMessages(),
      raw => (typeof raw === 'object' ? raw?.message?.content ?? [] : []) as never);
    expect(rendered.filter(message => message.type === 'assistant')).toHaveLength(1);
    expect(rendered.at(-1)?.durationMs).toBeGreaterThanOrEqual(3000);
  });
  it('accepts text-only snapshots after the first character and retains the complete final text', () => {
    const state = harness();
    window.updateMessages!(JSON.stringify([user, snapshot('修')]));
    vi.advanceTimersByTime(16);
    state.options.streamingContentRef.current = '修';
    window.updateMessages!(JSON.stringify([user, snapshot('修复已完成，所有检查通过。')]));
    vi.advanceTimersByTime(16);
    expect(state.getMessages().at(-1)?.content).toBe('修复已完成，所有检查通过。');
    window.onStreamEnd!();
    expect(state.getMessages().at(-1)?.content).toBe('修复已完成，所有检查通过。');
  });
  it('flushes all pending native items before cancelling the end timer', () => {
    const state = harness();
    window.updateMessages!(JSON.stringify([user, snapshot('中间说明', 'commentary'), snapshot('完成', 'final')]));
    window.onStreamEnd!();
    expect(state.getMessages().filter(message => message.type === 'assistant').map(message => message.content))
      .toEqual(['中间说明', '完成']);
    vi.advanceTimersByTime(50);
    expect(state.getMessages().at(-1)?.isStreaming).toBe(false);
  });
  it('does not copy a longer commentary into a different final item in the same turn', () => {
    const state = harness();
    const commentary = snapshot('这里是同回合较长的中间说明', 'commentary');
    window.updateMessages!(JSON.stringify([user, commentary]));
    vi.advanceTimersByTime(16);
    state.options.streamingContentRef.current = commentary.content ?? '';
    window.updateMessageTail!(JSON.stringify([commentary, snapshot('完成')]), 1);
    window.onStreamEnd!();
    expect(state.getMessages().at(-1)?.content).toBe('完成');
    expect(state.getMessages().at(-1)?.raw).toMatchObject({ codexItemId: 'final' });
  });
  it('keeps a shorter authoritative correction for the same item', () => {
    const state = harness();
    window.updateMessages!(JSON.stringify([user, snapshot('原始较长预览内容')]));
    vi.advanceTimersByTime(16);
    state.options.streamingContentRef.current = '原始较长预览内容';
    window.updateMessages!(JSON.stringify([user, snapshot('纠正')]));
    window.onStreamEnd!();
    expect(state.getMessages().at(-1)?.content).toBe('纠正');
    expect(state.getMessages().at(-1)?.raw).toMatchObject({ message: { content: [{ type: 'text', text: '纠正' }] } });
  });
  it('applies a buffered full snapshot before the next batch extends its tail', () => {
    const state = harness();
    const commentary = snapshot('先检查代码', 'commentary');
    const patch: ClaudeMessage = { ...snapshot('', 'patch'), raw: {
      ...snapshot('', 'patch').raw as object,
      message: { content: [{ type: 'tool_use', id: 'patch', name: 'apply_patch', input: { patch: '*** Begin Patch\n*** End Patch' } }] },
    } };
    const following = snapshot('接着运行验证', 'following');
    window.updateMessages!(JSON.stringify([user, commentary, patch]), 1);
    window.updateMessageTail!(JSON.stringify([following]), 3, 2);

    expect(state.getMessages().map(message => typeof message.raw === 'object' ? message.raw?.codexItemId : undefined))
      .toEqual([undefined, 'commentary', 'patch', 'following']);
    vi.advanceTimersByTime(16);
    window.onStreamEnd!();
    expect(state.getMessages().filter(message => message.type === 'assistant')).toHaveLength(3);
  });
  it('retains earlier item corrections when a tail overtakes the buffered snapshot', () => {
    const state = harness();
    const first = snapshot('预览', 'commentary');
    const last = snapshot('正在检查', 'last');
    window.updateMessages!(JSON.stringify([user, first, last]), 1);
    vi.advanceTimersByTime(16);
    window.updateMessages!(JSON.stringify([user, snapshot('完整的中间说明', 'commentary'), last]), 2);
    window.updateMessageTail!(JSON.stringify([snapshot('检查完成', 'last')]), 2, 3);
    vi.advanceTimersByTime(16);

    expect(state.getMessages().map(message => message.content)).toEqual(['question', '完整的中间说明', '检查完成']);
  });
  it('preserves every native item when React batches a full snapshot, tail and stream end', () => {
    const { result } = renderHook(() => useState<ClaudeMessage[]>([user]), { reactStrictMode: true });
    harness(result.current[1]);
    const thinking: ClaudeMessage = { ...snapshot('', 'thinking'), raw: {
      ...snapshot('', 'thinking').raw as object,
      message: { content: [{ type: 'thinking', thinking: '检查变更的影响' }] },
    } };
    const patch: ClaudeMessage = { ...snapshot('', 'patch'), raw: {
      ...snapshot('', 'patch').raw as object,
      message: { content: [{ type: 'tool_use', id: 'patch', name: 'apply_patch', input: { patch: '*** Begin Patch\n*** End Patch' } }] },
    } };
    act(() => {
      window.updateMessages!(JSON.stringify([user, snapshot('预览', 'commentary'), thinking]), 1);
      vi.advanceTimersByTime(16);
    });
    act(() => {
      window.updateMessages!(JSON.stringify([user, snapshot('完整说明', 'commentary'), thinking, patch]), 2);
      window.updateMessageTail!(JSON.stringify([snapshot('验证完成')]), 4, 3);
      window.onStreamEnd!('4');
      vi.advanceTimersByTime(16);
    });

    expect(result.current[0].map(message => message.content)).toEqual(['question', '完整说明', '', '', '验证完成']);
    expect(result.current[0][2].raw).toMatchObject({ message: { content: [{ type: 'thinking', thinking: '检查变更的影响' }] } });
    expect(result.current[0][3].raw).toMatchObject({ message: { content: [{ type: 'tool_use', name: 'apply_patch' }] } });
    expect(result.current[0].some(message => message.isStreaming)).toBe(false);
  });
});
