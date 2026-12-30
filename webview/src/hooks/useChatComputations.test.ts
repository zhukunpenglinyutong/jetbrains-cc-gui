import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import type { TFunction } from 'i18next';
import type { ClaudeContentBlock, ClaudeMessage, ToolResultBlock } from '../types';
import { sliceLatestConversationTurn } from '../utils/turnScope';
import { deriveSessionTitle, deriveTodosForTurn, useChatComputations } from './useChatComputations';

interface TestMessage extends ClaudeMessage {
  __blocks?: ClaudeContentBlock[];
}

const getContentBlocks = (message: ClaudeMessage): ClaudeContentBlock[] =>
  (message as TestMessage).__blocks ?? [];

const user = (content: string): ClaudeMessage => ({ type: 'user', content });

const assistant = (blocks: ClaudeContentBlock[]): ClaudeMessage =>
  ({ type: 'assistant', __blocks: blocks }) as TestMessage;

const toolUse = (id: string, name: string, input: Record<string, unknown>): ClaudeContentBlock =>
  ({ type: 'tool_use', id, name, input });

describe('session tool result snapshots', () => {
  afterEach(cleanup);
  const resultMessage = (id: string, content: string, isError = false): ClaudeMessage => ({
    type: 'user',
    raw: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] },
  });
  const translate = ((key: string) => key) as TFunction;
  const text = (message: ClaudeMessage) => message.content ?? '';
  const blocks = (message: ClaudeMessage): ClaudeContentBlock[] => {
    const raw = message.raw;
    const content = raw && typeof raw === 'object' ? raw.content ?? raw.message?.content : null;
    return Array.isArray(content)
      ? content.filter((block): block is ClaudeContentBlock => block.type !== 'tool_result')
      : [];
  };
  const histories = {};
  const sessionRef = { current: 'session-a' };
  const reply = (content: string): ClaudeMessage => ({
    type: 'assistant', content, raw: { message: { content: [{ type: 'text', text: content }] } },
  });

  it.each([
    ['claude', 100, true], ['claude', 1000, true], ['codex', 100, true], ['codex', 1000, true],
    ['claude', 100, false], ['claude', 1000, false],
  ] as const)('avoids streaming history reads for %s, %i turns, collision=%s', (provider, size, collision) => {
    const history = Array.from({ length: size }, (_, i) => {
      const id = collision && i < 2 ? 'shared' : String(i);
      return [user(String(i)), { type: 'assistant', raw: { content: [toolUse(id, 'Read', {})] } } as ClaudeMessage,
        resultMessage(id, String(i))];
    }).flat();
    history.push(user('current'));
    const historical = new Set(history);
    const visible = history.filter((_, index) => index % 3 !== 2);
    let reads = 0;
    const read = (message: ClaudeMessage) => {
      if (historical.has(message)) reads++;
      return blocks(message);
    };
    const { result, rerender } = renderHook((tail: ClaudeMessage) => useChatComputations({
      t: translate, messages: [...history, tail], mergedMessages: [...visible, tail], subagentHistories: histories,
      customSessionTitle: null, restoredSessionTitle: null, streamingActive: true,
      currentProvider: provider, currentSessionId: 'session-a', currentSessionIdRef: sessionRef,
      getMessageText: text, getContentBlocks: read,
    }), { initialProps: reply('') });
    const find = result.current.findToolResult;
    reads = 0;
    for (let i = 1; i <= 30; i++) {
      rerender(reply('x'.repeat(i)));
      expect(result.current.findToolResult).toBe(find);
    }
    expect(find(collision ? 'shared' : '1', 3)?.content).toBe('1');
    expect(reads).toBe(0);
  });

  it.each(['claude', 'codex'])('skips historical block reads for 30 streaming %s text revisions', (provider) => {
    const history = [user('earlier'), reply('done'), user('current')];
    let reads = 0;
    const read = (message: ClaudeMessage) => {
      if (history.includes(message)) reads++;
      return blocks(message);
    };
    const { result, rerender } = renderHook(({ messages, sessionId, streamingActive }) => useChatComputations({
      t: translate, messages, mergedMessages: messages, subagentHistories: histories,
      customSessionTitle: null, restoredSessionTitle: null, streamingActive,
      currentProvider: provider, currentSessionId: sessionId, currentSessionIdRef: sessionRef,
      getMessageText: text, getContentBlocks: read,
    }), { initialProps: { messages: [...history, reply('')], sessionId: 'session-a', streamingActive: true } });
    const agents = result.current.allSubagents;
    reads = 0;
    for (let i = 1; i <= 30; i++) {
      rerender({ messages: [...history, reply('x'.repeat(i))], sessionId: 'session-a', streamingActive: true });
    }
    expect(reads).toBe(0);
    expect(result.current.allSubagents).toBe(agents);
    rerender({ messages: [...history, reply('new session')], sessionId: 'session-b', streamingActive: true });
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    rerender({ messages: [...history, reply('done')], sessionId: 'session-b', streamingActive: false });
    expect(reads).toBeGreaterThan(0);
  });

  it.each([
    ['claude', true], ['claude', false], ['codex', true],
  ] as const)('avoids a second full subagent scan for %s (streaming=%s)', (provider, streamingActive) => {
    const old = user('earlier request');
    const history = [old, assistant([]), user('current')];
    let reads = 0;
    const read = (message: ClaudeMessage) => {
      if (message === old) reads++;
      return getContentBlocks(message);
    };
    const makeMessages = (step: number) => {
      const tail = provider === 'codex' ? assistant([toolUse('tool', 'Read', {})]) : assistant([]);
      return [...history, { ...tail, content: String(step) }];
    };
    const { rerender } = renderHook(({ messages }) => useChatComputations({
      t: translate, messages, mergedMessages: messages, subagentHistories: histories,
      customSessionTitle: null, restoredSessionTitle: null, streamingActive,
      currentProvider: provider, currentSessionId: 'session-a', currentSessionIdRef: sessionRef,
      getMessageText: text, getContentBlocks: read,
    }), { initialProps: { messages: makeMessages(0) } });
    reads = 0;
    for (let step = 1; step <= 30; step++) rerender({ messages: makeMessages(step) });
    expect(reads).toBeLessThanOrEqual(30);
  });

  const mount = (messages: ClaudeMessage[], currentProvider = 'claude') => renderHook(
    ({ messages: current, sessionId }) => useChatComputations({
      t: translate, messages: current, mergedMessages: current,
      subagentHistories: histories, customSessionTitle: null, restoredSessionTitle: null,
      streamingActive: true, currentProvider, currentSessionId: sessionId,
      currentSessionIdRef: sessionRef, getMessageText: text, getContentBlocks: blocks,
    }),
    { initialProps: { messages, sessionId: 'session-a' } },
  );

  const write = (filePath: string): ClaudeMessage => ({
    type: 'assistant',
    raw: { content: [toolUse('tool-1', 'Write', { file_path: filePath, content: 'same content' })] },
  });

  it('reads tool receipts from nested blocks before outer display text', () => {
    const receipt: ClaudeMessage = {
      type: 'user', content: '[tool_result]',
      raw: { content: 'outer', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'done' }] } },
    };
    const { result } = mount([write('/a'), receipt]);
    expect(result.current.findToolResult('tool-1', 0)?.content).toBe('done');
  });

  it('invalidates the repeated lookup for corrections, filtering, prepends, clear and session changes', () => {
    const a = write('/a'), b = write('/b'), prompt = user('next');
    const tail = reply('stream');
    const first = resultMessage('tool-1', 'first');
    const second = resultMessage('tool-1', 'second');
    const raw = [a, first, prompt, b, tail];
    const visible = [a, prompt, b, tail];
    const { result, rerender } = renderHook(({ messages, merged, session }) => useChatComputations({
      t: translate, messages, mergedMessages: merged, subagentHistories: histories, customSessionTitle: null,
      restoredSessionTitle: null, streamingActive: true, currentProvider: 'claude', currentSessionId: session,
      currentSessionIdRef: sessionRef, getMessageText: text, getContentBlocks: blocks,
    }), { initialProps: { messages: raw, merged: visible, session: 'a' } });
    const find = (row: number) => result.current.findToolResult('tool-1', row)?.content;
    expect(find(0)).toBe('first');
    expect(find(2)).toBeUndefined();
    const pending = result.current.findToolResult;
    const done = [a, first, prompt, b, second, tail];
    rerender({ messages: done, merged: visible, session: 'a' });
    expect(result.current.findToolResult).not.toBe(pending);
    expect(find(2)).toBe('second');
    const corrected = [a, resultMessage('tool-1', 'fixed'), prompt, b, second, tail];
    rerender({ messages: corrected, merged: visible, session: 'a' });
    expect(find(0)).toBe('fixed');
    rerender({ messages: corrected, merged: [prompt, b, tail], session: 'a' });
    expect(find(1)).toBeUndefined();
    const earlier = user('earlier');
    rerender({ messages: [earlier, ...corrected], merged: [earlier, ...visible], session: 'a' });
    expect(find(1)).toBe('fixed');
    expect(find(3)).toBe('second');
    rerender({ messages: [], merged: [], session: 'b' });
    expect(find(1)).toBeUndefined();
    rerender({ messages: raw, merged: visible, session: 'b' });
    expect(find(0)).toBe('first');
    expect(find(2)).toBeUndefined();
  });

  it.each([true, false])('isolates pending, failed and successful writes with reused ids (new turn=%s)', newTurn => {
    const messages = [
      user('first'), write('/proj/a.txt'), resultMessage('tool-1', 'File created successfully at: /proj/a.txt'),
      ...(newTurn ? [user('second')] : []), write('/proj/b.txt'),
    ];
    const { result, rerender } = mount(messages);
    const files = () => result.current.filteredFileChanges.map(row => [row.filePath, row.status]);
    expect(files()).toEqual([['/proj/a.txt', 'A']]);
    expect(result.current.filteredFileChanges[0].operations[0].creationPath).toBe('/proj/a.txt');
    rerender({ messages: [...messages, resultMessage('tool-1', 'failed', true)], sessionId: 'session-a' });
    expect(files()).toEqual([['/proj/a.txt', 'A']]);
    rerender({ messages: [...messages, resultMessage('tool-1', 'updated')], sessionId: 'session-a' });
    expect(files()).toEqual([['/proj/a.txt', 'A'], ['/proj/b.txt', 'M']]);
    expect(result.current.filteredFileChanges[1].operations[0].oldStringKnown).toBe(false);
  });

  it('does not treat a creation receipt for another path as permission to delete', () => {
    const { result } = mount([write('/proj/b.txt'), resultMessage('tool-1', 'File created successfully at: /proj/a.txt')]);
    expect(result.current.filteredFileChanges).toMatchObject([{
      filePath: '/proj/b.txt', status: 'M', operations: [{ oldStringKnown: false }],
    }]);
  });

  it('declines overlapping writes to different paths with one ID and resumes at the next invocation', () => {
    const { result } = mount([
      write('/a'), write('/b'), resultMessage('tool-1', 'File created successfully at: /b'),
      write('/c'), resultMessage('tool-1', 'File created successfully at: /c'),
    ]);
    expect(result.current.filteredFileChanges.map(row => row.filePath)).toEqual(['/c']);
  });

  it('does not borrow a creation receipt that predates the only visible call', () => {
    const { result } = mount([resultMessage('tool-1', 'File created successfully at: /a'), user('next'), write('/a')]);
    expect(result.current.filteredFileChanges).toEqual([]);
  });

  it('refuses destructive undo when the recorded creation path is relative', () => {
    const { result } = mount([write('relative.txt'), resultMessage('tool-1', 'File created successfully at: relative.txt')]);
    expect(result.current.filteredFileChanges).toMatchObject([{
      status: 'M', operations: [{ oldStringKnown: false }],
    }]);
  });

  it('keeps separate ledger keys when a tool id edits the same path twice', () => {
    const { result } = mount([write('/a'), resultMessage('tool-1', 'File created successfully at: /a'),
      user('second'), write('/a'), resultMessage('tool-1', 'updated')]);
    const ops = result.current.filteredFileChanges[0].operations;
    expect(ops).toHaveLength(2);
    expect(ops[1].ledgerKey).not.toBe(ops[0].ledgerKey);
    expect(ops[1].oldStringKnown).toBe(false);
  });

  it('refreshes the tool index for middle corrections and results hidden by normalized text', () => {
    const first = user('first');
    const last = user('last');
    const original = resultMessage('tool', 'old');
    const revised = resultMessage('tool', 'revised');
    const { result, rerender } = mount([first, original, last, reply('a')]);
    const update = (tail: ClaudeMessage) => rerender({
      messages: [first, revised, last, tail], sessionId: 'session-a',
    });
    update(reply('b'));
    expect(result.current.findToolResult('tool', 1)?.content).toBe('revised');
    update({ type: 'assistant', raw: {
      content: [{ type: 'tool_result', tool_use_id: 'hidden', content: 'success' }],
      message: { content: [{ type: 'text', text: 'c' }] },
    } });
    expect(result.current.findToolResult('hidden', 3)?.content).toBe('success');
    update(reply('d'));
    expect(result.current.findToolResult('hidden', 3)).toBeNull();
  });

  it('refreshes rewind candidates when a streaming text tail gains or loses an edit', () => {
    const prompt = user('edit');
    const { result, rerender } = mount([prompt, reply('starting')]);
    const edit: ClaudeMessage = { type: 'assistant', raw: {
      message: { content: [toolUse('edit', 'Edit', { file_path: '/project/file.txt' })] },
    } };
    rerender({ messages: [prompt, edit], sessionId: 'session-a' });
    expect(result.current.rewindableMessages).toMatchObject([{ message: prompt, messagesAfterCount: 1 }]);
    rerender({ messages: [prompt, reply('done')], sessionId: 'session-a' });
    expect(result.current.rewindableMessages).toEqual([]);
  });

  it('keeps results from hidden rows while counting rewind positions in visible rows', () => {
    const hidden = resultMessage('earlier', 'receipt');
    const prompt = user('edit');
    const edit: ClaudeMessage = { type: 'assistant', raw: {
      content: [toolUse('edit', 'Edit', { file_path: '/project/file.txt' })],
    } };
    const { result, rerender } = renderHook((tail: ClaudeMessage) => useChatComputations({
      t: translate, messages: [hidden, prompt, edit, tail], mergedMessages: [prompt, edit, tail],
      subagentHistories: histories, customSessionTitle: null, restoredSessionTitle: null, streamingActive: true,
      currentProvider: 'claude', currentSessionId: 'session-a', currentSessionIdRef: sessionRef,
      getMessageText: text, getContentBlocks: blocks,
    }), { initialProps: reply('partial') });
    const rewind = result.current.rewindableMessages;
    rerender(reply('longer'));
    expect(result.current.findToolResult('earlier', 0)?.content).toBe('receipt');
    expect(result.current.rewindableMessages).toBe(rewind);
    expect(rewind).toMatchObject([{ messageIndex: 0, message: prompt, messagesAfterCount: 2 }]);
  });

  it('applies background completions while the streamed text reuses the tool history', () => {
    const history = [user('start'), assistant([toolUse('agent', 'Agent', {
      subagent_type: 'research', description: 'Check a file', prompt: 'Read', run_in_background: true,
    })]), user('continue')];
    const { result, rerender } = renderHook(({ tail, subagentHistories }) => {
      const messages = [...history, tail];
      return useChatComputations({
        t: translate, messages, mergedMessages: messages, subagentHistories,
        customSessionTitle: null, restoredSessionTitle: null, streamingActive: true,
        currentProvider: 'claude', currentSessionId: 'session-a', currentSessionIdRef: sessionRef,
        getMessageText: text, getContentBlocks,
      });
    }, { initialProps: { tail: reply('partial'), subagentHistories: histories } });
    expect(result.current.subagents).toMatchObject([{ id: 'agent', status: 'running' }]);
    rerender({ tail: reply('longer'), subagentHistories: {
      agent: { success: true, completed: true, resultText: 'found it' },
    } });
    expect(result.current.subagents).toMatchObject([{ status: 'completed', resultText: 'found it' }]);
    rerender({ tail: assistant([toolUse('plan', 'TodoWrite', {
      todos: [{ content: 'verify', status: 'pending' }],
    })]), subagentHistories: histories });
    expect(result.current.globalTodos).toMatchObject([{ content: 'verify' }]);
  });

  it('keeps lookups stable across 30 text deltas while pending lookups stay empty', () => {
    const completed = resultMessage('done', 'ok');
    const { result, rerender } = mount([completed]);
    const lookup = result.current.findToolResult;
    const rawLookup = result.current.getToolResultRaw;
    for (let index = 0; index < 30; index += 1) {
      rerender({ messages: [completed, { type: 'assistant', content: 'x'.repeat(index + 1) }], sessionId: 'session-a' });
      expect(result.current.findToolResult).toBe(lookup);
      expect(result.current.getToolResultRaw).toBe(rawLookup);
      expect(lookup('pending', 0)).toBeNull();
    }
  });

  it('keeps background agents in scope while newer tools run, but narrows synchronous work', () => {
    const agent = (background: boolean): ClaudeMessage => ({
      type: 'assistant', raw: { content: [toolUse('agent', 'Agent', {
        subagent_type: 'research', description: 'Check a file', prompt: 'Read', run_in_background: background,
      })] },
    });
    const latest: ClaudeMessage[] = [user('next'), { type: 'assistant', raw: { content: [toolUse('read', 'Read', {})] } }];
    const { result, rerender } = mount([user('first'), agent(true), ...latest]);
    expect(result.current.allSubagents).toMatchObject([{ isAsync: true }]);
    rerender({ messages: [user('first'), agent(false), ...latest], sessionId: 'session-a' });
    expect(result.current.allSubagents).toEqual([]);
  });

  it('replaces revised results without mutating previously captured snapshots', () => {
    const initial = resultMessage('tool', 'initial');
    const { result, rerender } = mount([initial]);
    const oldLookup = result.current.findToolResult;
    expect(oldLookup('tool', 0)?.content).toBe('initial');
    const revised = resultMessage('tool', 'denied', true);
    rerender({ messages: [revised], sessionId: 'session-a' });
    expect(result.current.findToolResult('tool', 0)).toMatchObject({ content: 'denied', is_error: true });
    expect(result.current.getToolResultRaw('tool')).toBe(revised.raw);
    expect(oldLookup('tool', 0)?.content).toBe('initial');
  });

  it('releases old results on reset and does not reuse IDs across sessions', () => {
    const { result, rerender } = mount([resultMessage('tool', 'session A')]);
    result.current.findToolResult('tool', 0);
    rerender({ messages: [], sessionId: 'session-a' });
    expect(result.current.getToolResultRaw('tool')).toBeNull();
    rerender({ messages: [resultMessage('tool', 'session B')], sessionId: 'session-b' });
    expect(result.current.findToolResult('tool', 0)?.content).toBe('session B');
  });

  it('retains loaded results when older history is prepended', () => {
    const recent = resultMessage('recent', 'new');
    const { result, rerender } = mount([recent]);
    rerender({ messages: [resultMessage('older', 'old'), recent], sessionId: 'session-a' });
    expect(result.current.findToolResult('older', 0)?.content).toBe('old');
    expect(result.current.findToolResult('recent', 1)?.content).toBe('new');
    expect(result.current.findToolResult(undefined, 0)).toBeNull();
    expect(result.current.findToolResult('recent')).toBeNull();
  });

  it('uses a later result revision without confusing identical content from another tool', () => {
    const original = resultMessage('tool', 'pending output');
    const unrelated = resultMessage('other', 'pending output');
    const { result, rerender } = mount([original, unrelated]);
    const revised = resultMessage('tool', 'denied', true);
    rerender({ messages: [original, unrelated, revised], sessionId: 'session-a' });
    expect(result.current.findToolResult('tool', 0)).toMatchObject({ content: 'denied', is_error: true });
    expect(result.current.getToolResultRaw('tool')).toBe(revised.raw);
    expect(result.current.getToolResultRaw('other')).toBe(unrelated.raw);
    rerender({ messages: [resultMessage('tool', 'older history'), original, unrelated, revised], sessionId: 'session-a' });
    expect(result.current.findToolResult('tool', 0)?.content).toBe('denied');
  });

  it('keeps the agy checklist through a new turn until an update succeeds', () => {
    const plan = (id: string, steps: unknown[]): ClaudeMessage => ({
      type: 'assistant', raw: { content: [toolUse(id, 'update_steps', { steps })] },
    });
    const first = [user('Plan the work'), plan('initial', [{ title: 'Review output', status: 'pending' }]),
      resultMessage('initial', 'Saved')];
    const { result, rerender } = mount(first, 'gemini');
    const oldPlan = [{ content: 'Review output', status: 'pending' }];
    expect(result.current.globalTodos).toEqual(oldPlan);

    const attemptedClear = [...first, user('Clear the plan'), plan('clear', [])];
    rerender({ messages: attemptedClear, sessionId: 'session-a' });
    expect(result.current.globalTodos).toEqual(oldPlan);
    rerender({ messages: [...attemptedClear, resultMessage('clear', 'Denied', true)], sessionId: 'session-a' });
    expect(result.current.globalTodos).toEqual(oldPlan);
    rerender({ messages: [...attemptedClear, resultMessage('clear', 'Cleared')], sessionId: 'session-a' });
    expect(result.current.globalTodos).toEqual([]);
  });

  it('remembers only the agy edit reviewed by the user, even after tool IDs change on reload', () => {
    const path = '/project/review.txt';
    const edit = (id: string, oldText: string, newText: string): ClaudeMessage[] => [
      { type: 'assistant', raw: { content: [toolUse(id, 'edit_file', { Path: path, Target: oldText, Replacement: newText })] } },
      resultMessage(id, 'Edited'),
    ];
    const original = edit('10', 'before', 'first edit');
    const later = edit('14', 'first edit', 'second edit');
    const { result, rerender, unmount } = mount(original, 'gemini');
    try {
      const operations = result.current.filteredFileChanges[0].operations;
      expect(operations).toHaveLength(1);
      rerender({ messages: [...original, ...later], sessionId: 'session-a' });
      act(() => window.handleDiffResult?.(JSON.stringify({
        filePath: path, action: 'APPLY', provider: 'gemini', sessionId: 'session-a',
        ledgerKeys: operations.map(({ ledgerKey }) => ledgerKey),
      })));
      expect(result.current.filteredFileChanges[0].operations.map(({ newString }) => newString)).toEqual(['second edit']);
      unmount();

      const restored = mount([...edit('stored-10', 'before', 'first edit'),
        ...edit('stored-14', 'first edit', 'second edit')], 'gemini');
      expect(restored.result.current.filteredFileChanges[0].operations.map(({ newString }) => newString)).toEqual(['second edit']);
    } finally {
      localStorage.removeItem('confirmed-edits-session-a');
    }
  });

  it('populates file change counts once thin streaming edit_file parameters are enriched from DB', () => {
    const thinEdit: ClaudeMessage = {
      type: 'assistant',
      raw: { content: [toolUse('edit-live-1', 'edit_file', { Path: '/project/live.ts' })] },
    };
    const res = resultMessage('edit-live-1', 'ok');
    const { result, rerender } = mount([user('update live.ts'), thinEdit, res], 'gemini');
    expect(result.current.filteredFileChanges).toEqual([]);

    const enrichedEdit: ClaudeMessage = {
      type: 'assistant',
      raw: {
        content: [toolUse('edit-live-1', 'edit_file', {
          Path: '/project/live.ts',
          Target: 'old line',
          Replacement: 'new line 1\nnew line 2',
        })],
      },
    };
    rerender({ messages: [user('update live.ts'), enrichedEdit, res], sessionId: 'session-a' });
    expect(result.current.filteredFileChanges).toHaveLength(1);
    expect(result.current.filteredFileChanges[0]).toMatchObject({
      filePath: '/project/live.ts',
      additions: 2,
      deletions: 1,
    });
  });
});

describe('deriveTodosForTurn', () => {
  it('clears the agy plan when the latest snapshot has no steps', () => {
    const messages = [
      user('First request'),
      assistant([toolUse('old', 'update_steps', { steps: [{ title: 'Old task', status: 'done' }] })]),
      user('Clear the task list'),
      assistant([toolUse('clear', 'update_steps', { steps: [] })]),
    ];

    const getToolResult = (id: string): ToolResultBlock => ({ type: 'tool_result', tool_use_id: id });
    expect(deriveTodosForTurn(messages, getContentBlocks, true, 'gemini', getToolResult)).toEqual([]);
    expect(deriveTodosForTurn(messages, getContentBlocks, false, 'gemini', getToolResult)).toEqual([]);
  });

  it('retains the previous agy plan when an attempted replacement fails', () => {
    const messages = [
      user('Track the task'),
      assistant([toolUse('old', 'update_steps', { steps: [{ title: 'Original task', status: 'in_progress' }] })]),
      assistant([toolUse('failed', 'update_steps', { steps: [] })]),
    ];
    const getToolResult = (id: string): ToolResultBlock => ({
      type: 'tool_result', tool_use_id: id, is_error: id === 'failed',
    });

    expect(deriveTodosForTurn(messages, getContentBlocks, false, 'gemini', getToolResult)).toEqual([
      { content: 'Original task', status: 'in_progress' },
    ]);
  });

  it('keeps agy update_steps entries when deriveTodosForTurn is called without a tool-result resolver', () => {
    const messages = [
      user('Track the task'),
      assistant([toolUse('step-1', 'update_steps', { steps: [{ title: 'Inspect files', status: 'in_progress' }] })]),
    ];

    expect(deriveTodosForTurn(messages, getContentBlocks, false, 'gemini')).toEqual([
      { content: 'Inspect files', status: 'in_progress' },
    ]);
  });

  it('does not carry a completed plan into a new user turn', () => {
    const messages = [
      user('previous request'),
      assistant([
        toolUse('plan-1', 'update_plan', {
          plan: Array.from({ length: 5 }, (_, index) => ({
            step: `Previous step ${index + 1}`,
            status: 'completed',
          })),
        }),
      ]),
      user('Only answer OK'),
    ];

    const latestTurn = sliceLatestConversationTurn(messages);
    expect(deriveTodosForTurn(latestTurn, getContentBlocks, true, 'codex')).toEqual([]);
  });

  it('does not revive an earlier Codex plan after a later turn settles', () => {
    const messages = [
      user('previous request'),
      assistant([
        toolUse('plan-1', 'update_plan', {
          plan: [
            { step: 'Inspect existing UI', status: 'in_progress' },
            { step: 'Implement page', status: 'pending' },
            { step: 'Verify integration', status: 'pending' },
          ],
        }),
      ]),
      user('follow-up request without a plan'),
      assistant([]),
    ];

    expect(deriveTodosForTurn(messages, getContentBlocks, false, 'codex')).toEqual([]);
  });

  it('shows the latest plan created in the current turn', () => {
    const messages = [
      user('previous request'),
      assistant([toolUse('old-plan', 'update_plan', {
        plan: [{ step: 'Old step', status: 'completed' }],
      })]),
      user('new request'),
      assistant([toolUse('new-plan', 'update_plan', {
        plan: [
          { step: 'First', status: 'in_progress' },
          { step: 'Second', status: 'pending' },
          { step: 'Third', status: 'pending' },
        ],
      })]),
    ];

    const latestTurn = sliceLatestConversationTurn(messages);
    expect(deriveTodosForTurn(latestTurn, getContentBlocks, true, 'codex')).toEqual([
      { content: 'First', status: 'in_progress' },
      { content: 'Second', status: 'pending' },
      { content: 'Third', status: 'pending' },
    ]);
  });

  it('does not carry completed structured tasks into a new user turn', () => {
    const messages = [
      user('previous request'),
      assistant([toolUse('task-create-1', 'TaskCreate', { subject: 'Previous task' })]),
      {
        type: 'user',
        raw: {
          content: [{
            type: 'tool_result',
            tool_use_id: 'task-create-1',
            content: 'Task #1 created successfully',
          }],
        },
      } as ClaudeMessage,
      assistant([toolUse('task-update-1', 'TaskUpdate', { taskId: '1', status: 'completed' })]),
      user('Only answer OK'),
    ];

    const latestTurn = sliceLatestConversationTurn(messages);
    expect(deriveTodosForTurn(latestTurn, getContentBlocks, true, 'claude')).toEqual([]);
  });

  it('keeps earlier todos when the full transcript is scoped (settled history replay)', () => {
    // Non-streaming scope feeds the WHOLE transcript to deriveTodosForTurn, so an
    // earlier turn's plan survives even when the last turn has no task tool —
    // exactly what a resumed history session needs to render its task list.
    const messages = [
      user('previous request'),
      assistant([toolUse('old-plan', 'update_plan', {
        plan: [
          { step: 'Kept step', status: 'completed' },
          { step: 'In-flight step', status: 'in_progress' },
        ],
      })]),
      user('Only answer OK'),
    ];

    expect(deriveTodosForTurn(messages, getContentBlocks, false, 'claude')).toEqual([
      { content: 'Kept step', status: 'completed' },
      { content: 'In-flight step', status: 'completed' },
    ]);
  });

  it('preserves Codex in-progress plan state after streaming settles', () => {
    const messages = [
      user('implement the fix'),
      assistant([toolUse('plan-1', 'update_plan', {
        plan: [
          { step: 'Inspect', status: 'completed' },
          { step: 'Implement', status: 'in_progress' },
        ],
      })]),
    ];

    expect(deriveTodosForTurn(messages, getContentBlocks, false, 'codex')).toEqual([
      { content: 'Inspect', status: 'completed' },
      { content: 'Implement', status: 'in_progress' },
    ]);
  });

  it.each([
    ['update_plan', { plan: [] }],
    ['TodoWrite', { todos: [] }],
  ])('treats a Codex empty %s snapshot as clearing the previous plan', (name, input) => {
    const messages = [
      user('implement the fix'),
      assistant([toolUse('plan-1', 'update_plan', {
        plan: [{ step: 'Old step', status: 'in_progress' }],
      })]),
      assistant([toolUse('plan-2', name, input)]),
    ];

    expect(deriveTodosForTurn(messages, getContentBlocks, false, 'codex')).toEqual([]);
  });

  it('lets Claude structured tasks survive an empty TodoWrite snapshot', () => {
    const messages = [
      user('implement the fix'),
      assistant([toolUse('legacy-todos', 'TodoWrite', {
        todos: [{ content: 'Legacy task', status: 'in_progress' }],
      })]),
      assistant([toolUse('task-create-1', 'TaskCreate', { subject: 'Review implementation' })]),
      {
        type: 'user',
        raw: {
          content: [{
            type: 'tool_result',
            tool_use_id: 'task-create-1',
            content: 'Task #1 created successfully',
          }],
        },
      } as ClaudeMessage,
      assistant([toolUse('empty-todos', 'TodoWrite', { todos: [] })]),
    ];

    expect(deriveTodosForTurn(messages, getContentBlocks, false, 'claude')).toEqual([
      { id: '1', content: 'Review implementation', status: 'pending' },
    ]);
  });
});

describe('deriveSessionTitle', () => {
  const messageText = (message: ClaudeMessage) => message.content ?? '';
  const derive = (overrides: Partial<Parameters<typeof deriveSessionTitle>[0]> = {}) => deriveSessionTitle({
    customSessionTitle: null,
    restoredSessionTitle: null,
    currentSessionId: null,
    messages: [],
    fallbackTitle: 'New Session',
    getMessageText: messageText,
    ...overrides,
  });

  it('prefers a user-set custom title over every other source', () => {
    expect(derive({
      customSessionTitle: 'Renamed by hand',
      restoredSessionTitle: { sessionId: 's1', title: 'CLI title' },
      currentSessionId: 's1',
      messages: [user('first prompt')],
    })).toBe('Renamed by hand');
  });

  it('prefers the CLI title of the session on screen over prompt derivation', () => {
    expect(derive({
      restoredSessionTitle: { sessionId: 's1', title: 'CLI title' },
      currentSessionId: 's1',
      messages: [user('mid-conversation prompt')],
    })).toBe('CLI title');
  });

  it('ignores a CLI title belonging to another session', () => {
    expect(derive({
      restoredSessionTitle: { sessionId: 'other', title: 'CLI title' },
      currentSessionId: 's1',
      messages: [user('first prompt')],
    })).toBe('first prompt');
  });

  it('falls back to the new-session label when nothing can title the session', () => {
    expect(derive({ messages: [{ type: 'assistant', content: 'hi' }] })).toBe('New Session');
  });

  it('skips tool-result carriers so a paginated page never titles from a tool row', () => {
    // The carrier's rendered text is not the "[tool_result]" marker, so only the
    // raw block type identifies it.
    const carrier: ClaudeMessage = {
      type: 'user',
      content: 'Bash tool output preview',
      raw: { message: { content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
    };
    expect(derive({ messages: [carrier, user('real prompt')] })).toBe('real prompt');
  });

  it('skips meta rows and internal XML wrappers', () => {
    expect(derive({
      messages: [
        { type: 'user', content: 'caveat', raw: { isMeta: true } } as ClaudeMessage,
        user('<local-command-caveat>noise</local-command-caveat>'),
        user('real prompt'),
      ],
    })).toBe('real prompt');
  });

  it('truncates a long prompt to the header budget', () => {
    expect(derive({ messages: [user('abcdefghijklmnopqrstuvwxyz')] })).toBe('abcdefghijklmno...');
    expect(derive({ messages: [user('abcdefghijklmn📌more')] })).toBe('abcdefghijklmn📌...');
  });

  it('keeps a compact command when it is the session prompt', () => {
    expect(derive({ messages: [user('/compact')] })).toBe('/compact');
  });
});

describe('rewind anchors skip steered rows', () => {
  afterEach(cleanup);
  const translate = ((key: string) => key) as TFunction;
  const text = (message: ClaudeMessage) => message.content ?? '';
  const blocks = (message: ClaudeMessage): ClaudeContentBlock[] =>
    (message as TestMessage).__blocks ?? [];
  const editTool = (id: string): ClaudeContentBlock =>
    ({ type: 'tool_use', id, name: 'edit_file', input: { Path: '/a.ts' } });
  const steered = (content: string, steerId = 'steer-1'): ClaudeMessage =>
    ({ type: 'user', content, raw: { steered: true, steerId } } as ClaudeMessage);
  const mount = (messages: ClaudeMessage[]) => renderHook(() => useChatComputations({
    t: translate, messages, mergedMessages: messages,
    subagentHistories: {}, customSessionTitle: null, restoredSessionTitle: null,
    streamingActive: false, currentProvider: 'claude', currentSessionId: 'session-a',
    currentSessionIdRef: { current: 'session-a' }, getMessageText: text, getContentBlocks: blocks,
  }));

  it('keeps the original question as the only rewind anchor', () => {
    // question, edit tool_use, steered insert, edit tool_use, assistant
    const messages: ClaudeMessage[] = [
      user('original question'),
      assistant([editTool('t1')]),
      steered('use the other file'),
      assistant([editTool('t2')]),
      assistant([]),
    ];
    const { result } = mount(messages);

    const anchors = result.current.rewindableMessages.map(entry => entry.messageIndex);
    // Only the original question is offered; the steered row is an insert.
    expect(anchors).toEqual([0]);
  });

  it('still scans past a steered row for a later file-modifying tool', () => {
    // The tool call after the insert belongs to the same turn, so the question
    // stays rewindable even though the insert sits between them.
    const messages: ClaudeMessage[] = [
      user('original question'),
      steered('insert'),
      assistant([editTool('t1')]),
      assistant([]),
    ];
    const { result } = mount(messages);

    expect(result.current.rewindableMessages.map(entry => entry.messageIndex)).toEqual([0]);
  });

  it('offers no anchor for a steered row even when a tool follows it', () => {
    const messages: ClaudeMessage[] = [
      steered('insert'),
      assistant([editTool('t1')]),
      assistant([]),
    ];
    const { result } = mount(messages);

    expect(result.current.rewindableMessages).toEqual([]);
  });
});
