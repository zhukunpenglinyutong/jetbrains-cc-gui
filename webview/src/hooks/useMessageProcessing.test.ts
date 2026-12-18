import { renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useMessageProcessing } from './useMessageProcessing.js';
import type { ClaudeMessage } from '../types/index.js';

const t = ((key: string) => key) as any;

const makeMessage = (
  type: ClaudeMessage['type'],
  content: string,
  extra?: Partial<ClaudeMessage>,
): ClaudeMessage => ({
  type,
  content,
  timestamp: new Date().toISOString(),
  ...extra,
});

describe('useMessageProcessing', () => {
  it('only projects the changing reply, including transitions to and from a hidden tail', () => {
    let reads = 0;
    const prompt = makeMessage('user', 'prompt');
    Object.defineProperty(prompt, 'raw', { get() { reads++; return undefined; } });
    const reply = (content: string, isMeta = false) =>
      makeMessage('assistant', content, { isStreaming: true, raw: { uuid: 'reply', isMeta } });
    const { result, rerender } = renderHook((tail: ClaudeMessage) => useMessageProcessing({
      messages: [prompt, tail], currentSessionId: 'thread', t,
    }), { initialProps: reply('start') });
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    rerender(reply('hidden', true));
    expect(result.current.mergedMessages).toEqual([prompt]);
    const final = reply('done');
    rerender(final);
    expect(result.current.mergedMessages).toEqual([prompt, final]);
    expect(reads).toBe(0);
  });

  it('rechecks grouping across skipped tool results when a tool becomes text', () => {
    const first = makeMessage('assistant', 'first', { __turnId: 1 });
    const resultRow = makeMessage('user', '[tool_result]');
    const tool = makeMessage('assistant', '', { __turnId: 1, raw: {
      uuid: 'tail', content: [{ type: 'tool_use', id: 'tool', name: 'Read' }],
    } });
    const { result, rerender } = renderHook((tail: ClaudeMessage) => useMessageProcessing({
      messages: [first, resultRow, tail], currentSessionId: 'thread', t,
    }), { initialProps: tool });
    expect(result.current.mergedMessages).toEqual([first, tool]);
    rerender(makeMessage('assistant', 'second', { __turnId: 1, raw: { uuid: 'tail' } }));
    expect(result.current.mergedMessages.map(m => m.content)).toEqual(['first\nsecond']);
  });

  it('matches a fresh projection when the last reply changes into a Codex answer or compaction row', () => {
    const question = makeMessage('assistant', '', { raw: { content: [{
      type: 'tool_use', id: 'question', name: 'codex_user_input',
      input: { questions: [{ id: 'pick', question: 'Pick one.' }] },
    }] } });
    const prompt = makeMessage('user', 'continue');
    const reply = makeMessage('assistant', 'reply');
    const render = (tail: ClaudeMessage) => useMessageProcessing({
      messages: [question, prompt, tail], currentSessionId: 'thread', t,
    }).mergedMessages;
    const { result, rerender } = renderHook(render, { initialProps: reply });
    for (const tail of [
      makeMessage('assistant', 'reply delta'),
      makeMessage('user', 'Answers to your questions:\n\nPick one.\nBlue', { isOptimistic: true }),
      reply,
      makeMessage('assistant', '', { raw: { type: 'system', subtype: 'compact_boundary' } }),
      reply,
      makeMessage('assistant', 'summary', { raw: { isCompactSummary: true } }),
    ]) {
      rerender(tail);
      const fresh = renderHook(render, { initialProps: tail });
      expect(result.current).toEqual(fresh.result.current);
      fresh.unmount();
    }
  });

  it('regroups earlier turns after the stream-ended marker expires', () => {
    const prefix = [
      makeMessage('assistant', 'one', { __turnId: 7 }),
      makeMessage('assistant', 'two', { __turnId: 7 }),
      makeMessage('user', 'next'),
    ];
    window.__lastStreamEndedTurnId = 7;
    window.__lastStreamEndedAt = Date.now();
    try {
      const { result, rerender } = renderHook((text: string) => useMessageProcessing({
        messages: [...prefix, makeMessage('assistant', text)], currentSessionId: 'thread', t,
      }), { initialProps: 'partial' });
      expect(result.current.mergedMessages).toHaveLength(4);
      window.__lastStreamEndedAt = Date.now() - 6000;
      rerender('done');
      expect(result.current.mergedMessages.map(m => m.content)).toEqual(['one\ntwo', 'next', 'done']);
    } finally {
      window.__lastStreamEndedAt = window.__lastStreamEndedTurnId = undefined;
    }
  });

  it('refreshes visibility when the translation of a placeholder changes', () => {
    const placeholder = makeMessage('user', '(empty)');
    const firstT = ((key: string) => key === 'chat.emptyMessage' ? 'empty' : key) as typeof t;
    const { result, rerender } = renderHook(({ translate }) => useMessageProcessing({
      messages: [placeholder], currentSessionId: 'thread', t: translate,
    }), { initialProps: { translate: firstT } });
    expect(result.current.mergedMessages).toEqual([]);
    rerender({ translate: firstT });
    rerender({ translate: t });
    expect(result.current.mergedMessages).toEqual([placeholder]);
  });

  it('keeps a projected task notification stable across deltas but refreshes on replacement', () => {
    const notice = makeMessage('user', '<task-notification><summary>Task done</summary></task-notification>');
    const { result, rerender } = renderHook(({ first, text }) => useMessageProcessing({
      messages: [first, makeMessage('assistant', text)], currentSessionId: 'thread', t,
    }), { initialProps: { first: notice, text: 'started' } });
    const projected = result.current.mergedMessages[0];
    expect(projected.type).toBe('task_notification');
    rerender({ first: notice, text: 'continued' });
    expect(result.current.mergedMessages[0]).toBe(projected);
    rerender({ first: { ...notice, content: 'normal question' }, text: 'done' });
    expect(result.current.mergedMessages[0]).toMatchObject({ type: 'user', content: 'normal question' });
    expect(notice.type).toBe('user');
  });

  it('only reuses a hook notification within its original session', () => {
    const hook = makeMessage('user', 'Hook completed', { raw: { origin: { kind: 'hook' } } });
    const { result, rerender } = renderHook((currentSessionId: string) => useMessageProcessing({
      messages: [hook], currentSessionId, t,
    }), { initialProps: 'first' });
    const projected = result.current.mergedMessages[0];
    expect(projected.type).toBe('notification');
    rerender('first');
    expect(result.current.mergedMessages[0]).toBe(projected);
    rerender('second');
    expect(result.current.mergedMessages[0]).toEqual(projected);
    expect(result.current.mergedMessages[0]).not.toBe(projected);
  });

  it('keeps native reasoning lifecycle metadata beside the same-turn answer', () => {
    const nativeRaw = { codexThreadId: 'native-thread', codexTurnId: 'native-turn', codexSnapshot: true };
    const messages: ClaudeMessage[] = [
      makeMessage('assistant', '', { raw: { ...nativeRaw, uuid: 'native-reasoning', codexItemType: 'reasoning',
        message: { content: [{ type: 'thinking', thinking: '', native: true, status: 'completed' }] } } }),
      makeMessage('assistant', 'Native answer', { raw: { ...nativeRaw, uuid: 'native-answer', codexItemType: 'agentMessage',
        message: { content: [{ type: 'text', text: 'Native answer' }] } } }),
    ];
    const { result } = renderHook(() => useMessageProcessing({ messages, currentSessionId: 'native-thread', t }));

    expect(result.current.mergedMessages).toHaveLength(1);
    expect(result.current.getContentBlocks(result.current.mergedMessages[0])).toEqual([
      { type: 'thinking', thinking: '', text: '', native: true, status: 'completed' },
      { type: 'text', text: 'Native answer' },
    ]);
  });

  it('hides empty native items without changing their raw lifecycle or identity', () => {
    const makeReasoning = (thinking: string, status: string): ClaudeMessage => makeMessage('assistant', '', {
      raw: { uuid: 'same-reasoning-item', codexThreadId: 'thread', codexTurnId: 'turn', codexItemType: 'reasoning',
        codexSnapshot: true, message: { content: [{ type: 'thinking', thinking, native: true, status }] } },
    });
    const started = makeReasoning('', 'inProgress');
    const { result, rerender } = renderHook(({ messages }) =>
      useMessageProcessing({ messages, currentSessionId: 'thread', t }), { initialProps: { messages: [started] } });
    expect(result.current.mergedMessages).toEqual([]);
    expect(started.raw).toMatchObject({ uuid: 'same-reasoning-item', message: {
      content: [{ type: 'thinking', thinking: '', native: true, status: 'inProgress' }],
    } });

    const streaming = makeReasoning('A public native summary', 'inProgress');
    rerender({ messages: [streaming] });
    expect(result.current.mergedMessages).toEqual([streaming]);

    const completed = makeReasoning('A public native summary', 'completed');
    rerender({ messages: [completed] });
    expect(result.current.mergedMessages).toEqual([completed]);

    rerender({ messages: [makeReasoning(' \n\t', 'completed')] });
    expect(result.current.mergedMessages).toEqual([]);
  });

  it('keeps visible reply text supplied beside an empty native item', () => {
    const message = makeMessage('assistant', 'The visible reply', { raw: {
      uuid: 'empty-native-with-reply', codexThreadId: 'thread', codexTurnId: 'turn',
      message: { content: [{ type: 'thinking', thinking: '', native: true, status: 'completed' }] },
    } });
    const { result } = renderHook(() => useMessageProcessing({ messages: [message], currentSessionId: 'thread', t }));
    expect(result.current.mergedMessages).toEqual([message]);
    expect(result.current.getContentBlocks(message).at(-1)).toEqual({ type: 'text', text: 'The visible reply' });
  });

  it('keeps restored replies apart when only the Claude boundary was saved', () => {
    const before = makeMessage('assistant', 'before');
    const after = makeMessage('assistant', 'after');
    const messages = [before, makeMessage('system', '', { raw: { subtype: 'compact_boundary' } }), after];
    const { result } = renderHook(() => useMessageProcessing({ messages, currentSessionId: 't', t }));
    expect(result.current.mergedMessages).toEqual([before, after]);
  });

  it('keeps summary-less native compaction boundaries between assistant fragments', () => {
    const messages = [makeMessage('assistant', 'before'),
      makeMessage('assistant', '', { raw: { uuid: 'cmp', isCompactSummary: true,
        summarizeMetadata: { native: true, status: 'completed', timestamp: 1_000, timestampSource: 'item' },
        message: { content: [{ type: 'text', text: '' }] } } }),
      makeMessage('assistant', 'after')];
    const { result } = renderHook(() => useMessageProcessing({ messages, currentSessionId: 't', t }));
    expect(result.current.mergedMessages.map((m) => m.type)).toEqual(['assistant', 'notification', 'assistant']);
    expect(result.current.getContentBlocks(result.current.mergedMessages[1])).toEqual([
      { type: 'compact_summary', title: 'chat.compactSummary.nativeCompleted', content: '',
        metadata: { native: true, status: 'completed', timestamp: 1_000, timestampSource: 'item' } },
    ]);
  });
  it('keeps assistant turns separate when a hidden message sits between them', () => {
    const messages: ClaudeMessage[] = [
      makeMessage('assistant', 'First assistant reply', {
        __turnId: 1,
        raw: { content: [{ type: 'text', text: 'First assistant reply' }] } as any,
        timestamp: '2026-04-01T10:00:00.000Z',
      }),
      makeMessage('user', '', {
        raw: '<command-name>/aimax:auto</command-name>\n<command-args>follow up</command-args>' as any,
        timestamp: '2026-04-01T10:00:01.000Z',
      }),
      makeMessage('assistant', 'Second assistant reply', {
        __turnId: 2,
        raw: { content: [{ type: 'text', text: 'Second assistant reply' }] } as any,
        timestamp: '2026-04-01T10:00:02.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({
        messages,
        currentSessionId: 'session-1',
        t,
      }),
    );

    expect(result.current.mergedMessages).toHaveLength(2);
    expect(result.current.mergedMessages.map((message) => message.content)).toEqual([
      'First assistant reply',
      'Second assistant reply',
    ]);
    expect(result.current.mergedMessages.map((message) => message.__turnId)).toEqual([1, 2]);
  });

  it('renders /compact as user message with summary notification', () => {
    const messages: ClaudeMessage[] = [
      // /compact command → stays as user message
      makeMessage('user', '', {
        raw: { message: { content: '<command-name>/compact</command-name><command-message>compact</command-message>' } },
        timestamp: '2026-01-01T10:00:00.000Z',
      }),
      // stdout → hidden (HIDDEN_OUTPUT_TAGS)
      makeMessage('user', '', {
        raw: { message: { content: '<local-command-stdout>Compacted Tip: test</local-command-stdout>' } },
        timestamp: '2026-01-01T10:00:01.000Z',
      }),
      // isCompactSummary → notification with collapsible compact_summary block
      makeMessage('user', '', {
        raw: { isCompactSummary: true, summarizeMetadata: { messagesSummarized: 10 }, message: { content: 'This session is being continued...' } },
        timestamp: '2026-01-01T10:00:02.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    // /compact user message + summary notification
    expect(result.current.mergedMessages).toHaveLength(2);
    expect(result.current.mergedMessages[0].type).toBe('user');
    expect(result.current.mergedMessages[1].type).toBe('notification');
  });

  it('keeps /compact arguments from text blocks and hides subsequent terminal output', () => {
    const userBlock = (text: string) => makeMessage('user', '', {
      raw: { type: 'user', message: { content: [{ type: 'text', text }] } },
    });
    const command = userBlock('<command-name>/compact</command-name><command-message>compact</command-message>'
      + '<command-args>keep examples</command-args>');
    const messages = [command, userBlock('<local-command-stdout>Compacted</local-command-stdout>'),
      userBlock('<local-command-stdout>Second line</local-command-stdout>')];
    const { result } = renderHook(() => useMessageProcessing({ messages, currentSessionId: 'session-1', t }));
    expect(result.current.mergedMessages).toEqual([command]);
    expect(result.current.getContentBlocks(command)).toEqual([{ type: 'text', text: '/compact keep examples' }]);
    expect(result.current.getMessageText(command)).toBe('/compact keep examples');
  });

  it('shows auto-compact summary as notification', () => {
    const messages: ClaudeMessage[] = [
      makeMessage('user', '', {
        raw: { isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation...' } },
        timestamp: '2026-01-01T10:00:00.000Z',
      }),
      makeMessage('assistant', 'Hello', {
        raw: { content: [{ type: 'text', text: 'Hello' }] } as any,
        timestamp: '2026-01-01T10:00:01.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    expect(result.current.mergedMessages).toHaveLength(2);
    expect(result.current.mergedMessages[0].type).toBe('notification');
    expect(result.current.mergedMessages[1].type).toBe('assistant');
  });

  it('reuses compact cards across deltas until their paired metadata changes', () => {
    const summary = makeMessage('user', 'Summary', {
      raw: { isCompactSummary: true, message: { content: 'Summary' } },
    });
    const boundary = (preTokens: number) => makeMessage('system', '', {
      raw: { subtype: 'compact_boundary', compactMetadata: { preTokens } },
    });
    const render = (prefix: ClaudeMessage[]) => useMessageProcessing({
      messages: [...prefix, summary, makeMessage('assistant', 'reply')], currentSessionId: 'thread', t,
    });
    const { result, rerender } = renderHook(render, { initialProps: [] as ClaudeMessage[] });
    const standalone = result.current.mergedMessages[0];
    rerender([]);
    expect(result.current.mergedMessages[0]).toBe(standalone);
    const first = boundary(4000);
    rerender([first]);
    const paired = result.current.mergedMessages[0];
    expect(paired.raw).toMatchObject({ compactMetadata: { preTokens: 4000 } });
    rerender([first]);
    expect(result.current.mergedMessages[0]).toBe(paired);
    rerender([boundary(5000)]);
    expect(result.current.mergedMessages[0].raw).toMatchObject({ compactMetadata: { preTokens: 5000 } });
    rerender([]);
    expect(result.current.mergedMessages[0].raw).not.toHaveProperty('compactMetadata');
    expect(summary.type).toBe('user');
  });

  it('renders the compaction card from the live two-row shape (boundary + summary)', () => {
    // Mirrors what ClaudeMessageHandler now adds for a /compact turn: the
    // boundary system row followed by the summary user row.
    const messages: ClaudeMessage[] = [
      makeMessage('system', '', {
        raw: {
          type: 'system',
          subtype: 'compact_boundary',
          compactMetadata: { trigger: 'manual', preTokens: 81779, postTokens: 10676, durationMs: 83390 },
        },
        timestamp: '2026-01-01T10:00:00.000Z',
      }),
      makeMessage('user', 'This session is being continued from a previous conversation...', {
        raw: { isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation...' } },
        timestamp: '2026-01-01T10:00:01.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    expect(result.current.mergedMessages).toHaveLength(1);
    const card = result.current.mergedMessages[0];
    expect(card.type).toBe('notification');
    expect(result.current.getContentBlocks(card)).toEqual([
      {
        type: 'compact_summary',
        title: 'chat.compactSummary.compactSummary',
        content: 'This session is being continued from a previous conversation...',
        metadata: { trigger: 'manual', preTokens: 81779, postTokens: 10676, durationMs: 83390 },
      },
    ]);
  });

  it('keeps standalone stdout hidden', () => {
    const messages: ClaudeMessage[] = [
      makeMessage('user', 'hello', { timestamp: '2026-01-01T10:00:00.000Z' }),
      makeMessage('user', '', {
        raw: { message: { content: '<local-command-stdout>orphan output</local-command-stdout>' } },
        timestamp: '2026-01-01T10:00:01.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    // Standalone stdout should be hidden (only hello visible)
    expect(result.current.mergedMessages).toHaveLength(1);
    expect(result.current.mergedMessages[0].content).toBe('hello');
  });

  it('swaps order when isCompactSummary precedes /compact', () => {
    // Real CLI output: isCompactSummary is written before /compact in JSONL
    const messages: ClaudeMessage[] = [
      // isCompactSummary comes first in file order
      makeMessage('user', '', {
        raw: { isCompactSummary: true, summarizeMetadata: { messagesSummarized: 10 }, message: { content: 'Summary...' } },
        timestamp: '2026-01-01T10:00:02.000Z',
      }),
      // /compact command follows
      makeMessage('user', '', {
        raw: { message: { content: '<command-name>/compact</command-name><command-message>compact</command-message>' } },
        timestamp: '2026-01-01T10:00:00.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    // /compact user message should be swapped before the summary notification
    expect(result.current.mergedMessages).toHaveLength(2);
    expect(result.current.mergedMessages[0].type).toBe('user');
    expect(result.current.mergedMessages[1].type).toBe('notification');
  });

  it('non-compact command with stdout remains hidden', () => {
    const messages: ClaudeMessage[] = [
      makeMessage('user', '', {
        raw: { message: { content: '<command-name>/aimax:auto</command-name><command-message>aimax:auto</command-message>' } },
        timestamp: '2026-01-01T10:00:00.000Z',
      }),
      makeMessage('user', '', {
        raw: { message: { content: '<local-command-stdout>some output</local-command-stdout>' } },
        timestamp: '2026-01-01T10:00:01.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    // Non-compact command renders as user message, stdout hidden
    expect(result.current.mergedMessages).toHaveLength(1);
    expect(result.current.mergedMessages[0].type).toBe('user');
  });

  it('shows new user message once after compact command during streaming', () => {
    // Simulates backend response after compaction: compact command with XML
    // tags + stdout, followed by a new user message. Verifies no duplicate.
    const messages: ClaudeMessage[] = [
      makeMessage('user', '', {
        raw: { message: { content: '<command-name>/compact</command-name><command-message>compact</command-message>' } },
        timestamp: '2026-01-01T10:00:00.000Z',
      }),
      makeMessage('user', '', {
        raw: { message: { content: '<local-command-stdout>Compacted Tip: ...</local-command-stdout>' } },
        timestamp: '2026-01-01T10:00:01.000Z',
      }),
      makeMessage('user', 'hello', {
        raw: { message: { content: [{ type: 'text', text: 'hello' }] } },
        timestamp: '2026-01-01T10:00:02.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    // /compact user message + user "hello" (no duplicate, stdout hidden)
    expect(result.current.mergedMessages).toHaveLength(2);
    expect(result.current.mergedMessages[0].type).toBe('user');
    expect(result.current.mergedMessages[1].type).toBe('user');
    expect(result.current.mergedMessages[1].content).toBe('hello');
  });

  it('renders optimistic /compact as user message during streaming (no XML tags yet)', () => {
    // When user sends /compact during streaming, the optimistic message
    // has no XML tags — it should render as a normal user message.
    // Only backend messages with XML tags should trigger compact grouping.
    const messages: ClaudeMessage[] = [
      makeMessage('user', '/compact', {
        raw: { message: { content: [{ type: 'text', text: '/compact' }] } },
        isOptimistic: true,
        timestamp: '2026-01-01T10:00:00.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    expect(result.current.mergedMessages).toHaveLength(1);
    expect(result.current.mergedMessages[0].type).toBe('user');
    expect(result.current.mergedMessages[0].content).toBe('/compact');
  });

  it('does not group /compact followed by another slash command', () => {
    const messages: ClaudeMessage[] = [
      makeMessage('user', '', {
        raw: { message: { content: '<command-name>/compact</command-name><command-message>compact</command-message>' } },
        timestamp: '2026-01-01T10:00:00.000Z',
      }),
      makeMessage('user', '/help', {
        raw: { message: { content: [{ type: 'text', text: '/help' }] } },
        timestamp: '2026-01-01T10:00:01.000Z',
      }),
    ];

    const { result } = renderHook(() =>
      useMessageProcessing({ messages, currentSessionId: 'session-1', t }),
    );

    // /compact user message + /help user message
    expect(result.current.mergedMessages).toHaveLength(2);
    expect(result.current.mergedMessages[0].type).toBe('user');
    expect(result.current.mergedMessages[1].type).toBe('user');
    expect(result.current.mergedMessages[1].content).toBe('/help');
  });
});
