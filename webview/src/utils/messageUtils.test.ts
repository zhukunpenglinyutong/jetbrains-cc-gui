import { describe, expect, it } from 'vitest';
import type { ClaudeMessage } from '../types';
import { reconstructTurnMetadata } from './turnMetadataReconstruction';
import {
  getMessageKey,
  reconcileMessageKeys,
  getContentBlocks,
  getMessageText,
  mergeConsecutiveAssistantMessages,
  formatCommandForDisplay,
  formatCommandForResubmit,
  formatTaskNotificationForDisplay,
  createTaskNotificationBlock,
  attachCompactBoundaryMetadata,
  hasCommandMessageTag,
  hasTaskNotificationTag,
  isTaskNotificationOnlyMessage,
  isSyntheticToolMessageContent,
  hasNonHumanOrigin,
  shouldShowMessage,
  isCompactCommandMessage,
  TASK_STATUS_COLORS,
} from './messageUtils';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const makeMsg = (
  type: ClaudeMessage['type'],
  content: string,
  extra?: Partial<ClaudeMessage>,
): ClaudeMessage => ({
  type,
  content,
  timestamp: new Date().toISOString(),
  ...extra,
});

// ---------------------------------------------------------------------------
// getMessageKey — __turnId support
// ---------------------------------------------------------------------------

describe('getMessageKey', () => {
  it('returns uuid when present', () => {
    const msg = makeMsg('assistant', 'hello', { raw: { uuid: 'abc-123' } as any });
    expect(getMessageKey(msg, 0)).toBe('abc-123');
  });

  it('returns uuid even when __turnId is also present', () => {
    const msg = makeMsg('assistant', 'hello', {
      raw: { uuid: 'abc-123' } as any,
      __turnId: 5,
    });
    expect(getMessageKey(msg, 0)).toBe('abc-123');
  });

  it('returns __turnId-based key when uuid is absent', () => {
    const msg = makeMsg('assistant', 'hello', { __turnId: 3 });
    expect(getMessageKey(msg, 0)).toBe('turn-3');
  });

  it('falls back to type-timestamp when both uuid and __turnId are absent', () => {
    const ts = '2024-01-01T00:00:00Z';
    const msg = makeMsg('user', 'hello', { timestamp: ts });
    expect(getMessageKey(msg, 0)).toBe(`user-${ts}`);
  });

  it('falls back to type-index when no uuid, __turnId, or timestamp', () => {
    const msg: ClaudeMessage = { type: 'assistant', content: 'hi' };
    expect(getMessageKey(msg, 7)).toBe('assistant-7');
  });
});

describe('reconcileMessageKeys', () => {
  it('reuses the historical records and key list across 30 updates to a thousand-turn chat', () => {
    const history = Array.from({ length: 1000 }, (_, i): ClaudeMessage[] => [
      { type: 'user', content: 'request', raw: { uuid: 'user-' + i } },
      { type: 'assistant', content: 'answer', raw: { uuid: 'assistant-' + i } },
    ]).flat();
    const tail: ClaudeMessage = { type: 'assistant', content: '', __turnId: 42 };
    const initial = reconcileMessageKeys([...history, tail], undefined, 'chat');
    let snapshot = initial;
    let rebuilt = 0;
    for (let i = 0; i < 30; i++) {
      const next = { ...tail, content: 'text ' + i, raw: { uuid: 'live' } };
      const updated = reconcileMessageKeys([...history, next], snapshot, 'chat');
      rebuilt += history.filter((_, index) => snapshot.records[index] !== updated.records[index]).length;
      expect(updated.records.at(-1)?.message).toBe(next);
      snapshot = updated;
    }
    expect(rebuilt).toBe(0);
    expect(snapshot.keys).toBe(initial.keys);
    expect(initial.records.at(-1)?.message).toBe(tail);
    // A prepend must still find the enriched UUID when the stream-only turn id disappears.
    const older: ClaudeMessage = { type: 'user', content: 'older' };
    const replay = reconcileMessageKeys([older, ...history, { type: 'assistant', raw: { uuid: 'live' } }], snapshot, 'chat');
    expect(replay.keys.at(-1)).toBe(initial.keys.at(-1));
  });

  it('reconciles replacements, reordering and duplicated aliases against the whole list', () => {
    const first: ClaudeMessage = { type: 'user', raw: { uuid: 'shared' } };
    const other: ClaudeMessage = { type: 'user', raw: { uuid: 'other' } };
    const last: ClaudeMessage = { type: 'assistant', raw: { uuid: 'shared' } };
    const old = reconcileMessageKeys([first, other, last], undefined, 'chat');
    const changed = reconcileMessageKeys([other, first, { ...last }], old, 'chat');
    expect(changed.keys).toEqual([old.keys[1], old.keys[0], old.keys[2]]);
    const replacement = reconcileMessageKeys([first, other, { ...last, raw: { uuid: 'new' } }], old, 'chat');
    expect(replacement.keys).toEqual([old.keys[0], old.keys[1], 'chat:new']);
    expect(reconcileMessageKeys([], old, 'chat').records).toEqual([]);
  });

  it('deduplicates repeated UUIDs, turn IDs, timestamps, and fallback keys', () => {
    const messages = [
      { type: 'user', content: 'a', raw: { uuid: 'same' } },
      { type: 'user', content: 'b', raw: { uuid: 'same' } },
      { type: 'assistant', content: 'c', __turnId: 7 },
      { type: 'assistant', content: 'd', __turnId: 7 },
      { type: 'user', content: 'e', timestamp: '2026-01-01T00:00:00Z' },
      { type: 'user', content: 'f', timestamp: '2026-01-01T00:00:00Z' },
      { type: 'error', content: 'g' },
      { type: 'error', content: 'h' },
    ] as ClaudeMessage[];

    const snapshot = reconcileMessageKeys(messages, undefined, 'session-a');

    expect(new Set(snapshot.keys).size).toBe(messages.length);
  });

  it('keeps existing keys when a duplicate is prepended', () => {
    const existing = { type: 'user', content: 'existing', raw: { uuid: 'duplicate' } } as ClaudeMessage;
    const first = reconcileMessageKeys([existing], undefined, 'session-a');
    const prepended = { type: 'user', content: 'new', raw: { uuid: 'duplicate' } } as ClaudeMessage;

    const next = reconcileMessageKeys([prepended, existing], first, 'session-a');

    expect(next.keys[1]).toBe(first.keys[0]);
    expect(next.keys[0]).not.toBe(next.keys[1]);
  });

  it('does not let a prepended timestamp match steal a later UUID key', () => {
    const oldA = {
      type: 'user', content: 'A', timestamp: 'shared-time', raw: { uuid: 'uuid-a' },
    } as ClaudeMessage;
    const oldB = {
      type: 'user', content: 'B', timestamp: 'shared-time', raw: { uuid: 'uuid-b' },
    } as ClaudeMessage;
    const first = reconcileMessageKeys([oldA, oldB], undefined, 'session-a');
    const newC = {
      type: 'user', content: 'C', timestamp: 'shared-time', raw: { uuid: 'uuid-c' },
    } as ClaudeMessage;
    const replayA = { ...oldA, raw: { uuid: 'uuid-a' } } as ClaudeMessage;
    const replayB = { ...oldB, raw: { uuid: 'uuid-b' } } as ClaudeMessage;

    const next = reconcileMessageKeys([newC, replayA, replayB], first, 'session-a');

    expect(next.keys[1]).toBe(first.keys[0]);
    expect(next.keys[2]).toBe(first.keys[1]);
    expect(next.keys[0]).not.toBe(first.keys[0]);
  });

  it('keeps the prompt anchor through serialized confirmation, history prepend and UUID replay', () => {
    const optimistic = makeMsg('user', 'check @terminal', { isOptimistic: true, raw: { clientMessageId: 'two' } });
    const first = reconcileMessageKeys([optimistic], undefined, 'chat');
    const confirmed = makeMsg('user', 'check Terminal Output', {
      timestamp: 'confirmed', raw: JSON.stringify({ clientMessageId: 'two', uuid: 'sent' }),
    });
    const earlier = makeMsg('user', 'check @terminal', { timestamp: optimistic.timestamp, raw: { clientMessageId: 'one' } });
    const next = reconcileMessageKeys([earlier, confirmed], first, 'chat');
    expect(next.keys[1]).toBe(first.keys[0]);
    expect(next.keys[0]).not.toBe(first.keys[0]);
    const replay = { ...confirmed, timestamp: 'replayed', raw: { uuid: 'sent' } };
    expect(reconcileMessageKeys([earlier, replay], next, 'chat').keys).toEqual(next.keys);
  });

  it('does not reuse a different send’s anchor when timestamps match', () => {
    const prompt = makeMsg('user', 'continue', { raw: { clientMessageId: 'one' } });
    const replacement = { ...prompt, raw: { clientMessageId: 'two' } };
    const previous = reconcileMessageKeys([prompt], undefined, 'chat');
    expect(reconcileMessageKeys([replacement], previous, 'chat').keys[0]).not.toBe(previous.keys[0]);

    expect(reconcileMessageKeys([replacement, makeMsg('assistant', 'OK')], previous, 'chat').keys[0]).not.toBe(previous.keys[0]);
  });

  it('does not recycle a client key for a conflicting UUID, even if the original row disappears', () => {
    const prompt = makeMsg('user', 'continue', { raw: { clientMessageId: 'one', uuid: 'uuid-1' } });
    const other = { ...prompt, raw: { clientMessageId: 'one', uuid: 'uuid-2' } };
    const previous = reconcileMessageKeys([prompt], undefined, 'chat');
    expect(reconcileMessageKeys([other], previous, 'chat').keys[0]).not.toBe(previous.keys[0]);
    const replay = reconcileMessageKeys([{ ...prompt, raw: { uuid: 'uuid-1' } }], previous, 'chat');
    expect(reconcileMessageKeys([other], replay, 'chat').keys[0]).not.toBe(previous.keys[0]);
    const next = reconcileMessageKeys([other, { ...prompt }], previous, 'chat');
    expect(next.keys[1]).toBe(previous.keys[0]);
    expect(next.keys[0]).not.toBe(previous.keys[0]);
  });

  it.each([
    [{ uuid: 'u1' }, { clientMessageId: 'c2', uuid: 'u1' }],
    [{ clientMessageId: 'c1' }, { clientMessageId: 'c1', uuid: 'u2' }],
  ])('retains both IDs through partial replay %o and prefers the exact pair', (partial, conflict) => {
    const original = makeMsg('user', 'continue', { raw: { clientMessageId: 'c1', uuid: 'u1' } });
    const first = reconcileMessageKeys([original], undefined, 'chat');
    const weak = { ...original, raw: partial };
    const replay = reconcileMessageKeys([weak], first, 'chat');
    expect(replay.keys).toEqual(first.keys);
    const replacement = reconcileMessageKeys([{ ...original, raw: conflict }], replay, 'chat');
    expect(replacement.keys).not.toEqual(first.keys);
    const prepended = reconcileMessageKeys([weak, { ...original }], replay, 'chat');
    expect(prepended.keys[1]).toBe(first.keys[0]);
    expect(prepended.keys[0]).not.toBe(first.keys[0]);
  });

  it('retains one key through turn ID and UUID identity enrichment', () => {
    const turnOnly = { type: 'assistant', content: '', __turnId: 42 } as ClaudeMessage;
    const first = reconcileMessageKeys([turnOnly], undefined, 'session-a');
    const enriched = {
      ...turnOnly,
      raw: { uuid: 'assistant-uuid' },
    } as ClaudeMessage;
    const second = reconcileMessageKeys([enriched], first, 'session-a');
    const uuidOnly = { ...enriched, __turnId: undefined } as ClaudeMessage;
    const third = reconcileMessageKeys([uuidOnly], second, 'session-a');

    expect(second.keys[0]).toBe(first.keys[0]);
    expect(third.keys[0]).toBe(first.keys[0]);
  });

  it('keeps duplicate references unique and stable by occurrence', () => {
    const message = { type: 'assistant', content: 'duplicate reference' } as ClaudeMessage;
    const first = reconcileMessageKeys([message, message], undefined, 'session-a');
    const second = reconcileMessageKeys([message, message], first, 'session-a');

    expect(new Set(first.keys).size).toBe(2);
    expect(second.keys).toEqual(first.keys);
  });

  it('changes the key namespace when the session scope changes', () => {
    const message = { type: 'user', content: 'same', raw: { uuid: 'message-1' } } as ClaudeMessage;
    const first = reconcileMessageKeys([message], undefined, 'session-a');
    const second = reconcileMessageKeys([message], first, 'session-b');

    expect(second.keys[0]).not.toBe(first.keys[0]);
  });
});

// ---------------------------------------------------------------------------
// getContentBlocks — synthetic tool content filtering
// ---------------------------------------------------------------------------

describe('getContentBlocks', () => {
  const normalizeBlocks = (raw: any) => raw?.content ?? null;
  const localizeMessage = (text: string) => text;

  it('does not append synthetic Tool content for tool-only messages', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Tool: shell_command',
      raw: {
        content: [
          { type: 'tool_use', id: 'tool-1', name: 'shell_command', input: { command: 'git status' } },
        ],
      } as any,
    };

    const result = getContentBlocks(message, normalizeBlocks, localizeMessage);

    expect(result).toHaveLength(1);
    expect(result[0].type).toBe('tool_use');
  });

  it('does not append repeated synthetic Tool content for merged tool-only messages', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: 'Tool: shell_command\nTool: shell_command',
      raw: {
        content: [
          { type: 'tool_use', id: 'tool-1', name: 'shell_command', input: { command: 'git status' } },
          { type: 'tool_use', id: 'tool-2', name: 'shell_command', input: { command: 'git diff' } },
        ],
      } as any,
    };

    const result = getContentBlocks(message, normalizeBlocks, localizeMessage);

    expect(result).toHaveLength(2);
    expect(result.every((block) => block.type === 'tool_use')).toBe(true);
  });

  it('still appends real fallback content when raw has only tool blocks', () => {
    const message: ClaudeMessage = {
      type: 'assistant',
      content: '命令已经执行完成。',
      raw: {
        content: [
          { type: 'tool_use', id: 'tool-1', name: 'shell_command', input: { command: 'git status' } },
        ],
      } as any,
    };

    const result = getContentBlocks(message, normalizeBlocks, localizeMessage);

    expect(result.map((block) => block.type)).toEqual(['tool_use', 'text']);
    expect((result[1] as any).text).toBe('命令已经执行完成。');
  });
});

describe('isSyntheticToolMessageContent', () => {
  it('requires a tool_use block', () => {
    expect(isSyntheticToolMessageContent('Tool: shell_command', [{ type: 'text', text: 'x' }])).toBe(false);
  });

  it('matches single and repeated synthetic tool titles', () => {
    const blocks = [{ type: 'tool_use', id: 'tool-1', name: 'shell_command', input: {} }] as any;

    expect(isSyntheticToolMessageContent('Tool: shell_command', blocks)).toBe(true);
    expect(isSyntheticToolMessageContent('Tool: shell_command\nTool: apply_patch', blocks)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// mergeConsecutiveAssistantMessages — __turnId preservation
// ---------------------------------------------------------------------------

describe('mergeConsecutiveAssistantMessages', () => {
  it('keeps adjacent replies separate before the compaction rows arrive', () => {
    const first = makeMsg('assistant', 'before', { __turnId: 2, __compactClosed: true });
    const next = makeMsg('assistant', 'after', { __turnId: 2, isStreaming: true });
    expect(mergeConsecutiveAssistantMessages([first, next], normalizeBlocks)).toEqual([first, next]);
  });

  it('merges native Codex fragments despite a runtime turn marker on only the last item', () => {
    const native = (item: string, turn = 'turn-1', thread = 'thread-1') => ({
      codexThreadId: thread, codexTurnId: turn, uuid: item,
      content: [{ type: 'tool_use' as const, id: item, name: 'bash', input: { command: item } }],
    });
    const messages = [makeMsg('assistant', 'Tool: bash', { raw: native('one') }),
      makeMsg('user', '[tool_result]', { raw: { content: [{ type: 'tool_result', tool_use_id: 'one', content: 'ok' }] } }),
      makeMsg('assistant', 'Tool: bash', { raw: { ...native('two'), turnUsage: { output_tokens: 50 }, turnCostUsd: 0.25 },
        __turnId: 9, isStreaming: true })];
    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(1);
    expect((result[0].raw as { content: unknown[] }).content).toHaveLength(2);
    expect(result[0].isStreaming).toBe(true);
    expect(result[0].__turnId).toBe(9);
    expect((result[0].raw as Record<string, unknown>).turnUsage).toEqual({ output_tokens: 50 });
    expect((result[0].raw as Record<string, unknown>).turnCostUsd).toBe(0.25);
  });

  it('keeps native Codex turns and child threads separate without runtime markers', () => {
    const native = (turn: string, thread = 'thread-1') => ({ codexThreadId: thread, codexTurnId: turn,
      content: [{ type: 'text' as const, text: 'content' }] });
    const messages = [makeMsg('assistant', 'first', { raw: native('one') }),
      makeMsg('assistant', 'second', { raw: native('two') }),
      makeMsg('assistant', 'child', { raw: native('two', 'child-thread') })];
    expect(mergeConsecutiveAssistantMessages(messages, normalizeBlocks)).toHaveLength(3);
  });

  it('keeps same native turn together after stream end, including commentary around tools', () => {
    window.__lastStreamEndedTurnId = 9;
    window.__lastStreamEndedAt = Date.now();
    try {
      const metadata = { codexThreadId: 'thread-1', codexTurnId: 'turn-1' };
      const messages = [makeMsg('assistant', 'Investigating', { raw: { ...metadata, content: [{ type: 'text', text: 'Investigating' }] } }),
        makeMsg('assistant', 'Tool: bash', { __turnId: 9, raw: { ...metadata, content: [{ type: 'tool_use', id: 'one', name: 'bash' }] } }),
        makeMsg('assistant', 'Done', { __turnId: 9, raw: { ...metadata, content: [{ type: 'text', text: 'Done' }] } })];
      expect(mergeConsecutiveAssistantMessages(messages, normalizeBlocks)).toHaveLength(1);
    } finally {
      window.__lastStreamEndedTurnId = undefined;
      window.__lastStreamEndedAt = undefined;
    }
  });

  it('keeps the duration stamped on the last native item so the footer still renders', () => {
    const metadata = { codexThreadId: 'thread-1', codexTurnId: 'turn-1' };
    const messages = [
      makeMsg('assistant', 'Tool: bash', { raw: { ...metadata, uuid: 'tool',
        content: [{ type: 'tool_use', id: 'tool', name: 'bash', input: { command: 'ls' } }] } }),
      makeMsg('assistant', 'Done', { durationMs: 12000, raw: { ...metadata, uuid: 'final',
        content: [{ type: 'text', text: 'Done' }] } }),
    ];
    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(1);
    expect(result[0].durationMs).toBe(12000);
  });

  it('leaves the duration unset while no native item of the turn has one', () => {
    const metadata = { codexThreadId: 'thread-1', codexTurnId: 'turn-1' };
    const messages = [
      makeMsg('assistant', 'One', { raw: { ...metadata, uuid: 'one', content: [{ type: 'text', text: 'One' }] } }),
      makeMsg('assistant', 'Two', { raw: { ...metadata, uuid: 'two', content: [{ type: 'text', text: 'Two' }] } }),
    ];
    expect(mergeConsecutiveAssistantMessages(messages, normalizeBlocks)[0].durationMs).toBeUndefined();
  });

  it('gives a restored multi-row turn the same footer fields as the live turn', () => {
    // History shape: one row per transcript line, no __turnId, footer data only
    // recoverable from the transcript timestamps and per-call usage.
    const line = (type: 'user' | 'assistant', at: string, content: unknown[], id?: string) => ({
      type, timestamp: at,
      message: { ...(id ? { id, usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 5 } } : {}), content },
    });
    const restored = [
      makeMsg('user', 'list files', { raw: line('user', '2026-11-15T10:00:00.000Z', [{ type: 'text', text: 'list files' }]) as any }),
      makeMsg('assistant', 'Tool: bash', { raw: line('assistant', '2026-11-15T10:00:03.000Z',
        [{ type: 'tool_use', id: 'tool-1', name: 'bash', input: { command: 'ls' } }], 'msg-1') as any }),
      makeMsg('user', '[tool_result]', { raw: line('user', '2026-11-15T10:00:04.000Z',
        [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'a.txt' }]) as any }),
      makeMsg('assistant', 'One file.', { raw: line('assistant', '2026-11-15T10:00:07.500Z',
        [{ type: 'text', text: 'One file.' }], 'msg-2') as any }),
    ];
    const restoredTurn = mergeConsecutiveAssistantMessages(reconstructTurnMetadata(restored), normalizeBlocks)
      .filter((m) => m.type === 'assistant');

    // Live shape: the backend stamps turnUsage on the turn's row and the
    // webview stamps durationMs at stream end.
    const liveTurnUsage = { input_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 180, output_tokens: 10 };
    const live = makeMsg('assistant', 'One file.', { __turnId: 3, durationMs: 7500,
      raw: { turnUsage: liveTurnUsage, content: [{ type: 'text', text: 'One file.' }] } as any });

    expect(restoredTurn).toHaveLength(1);
    expect(restoredTurn[0].durationMs).toBe(live.durationMs);
    expect((restoredTurn[0].raw as Record<string, unknown>).turnUsage).toEqual(liveTurnUsage);
  });

  const normalizeBlocks = (raw: unknown): any[] => {
    if (!raw || typeof raw !== 'object') return [];
    const r = raw as any;
    const blocks = r.content ?? r.message?.content;
    return Array.isArray(blocks) ? blocks : [];
  };

  it('preserves __turnId from first message in merged group', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', 'part1', {
        __turnId: 2,
        raw: { content: [{ type: 'text', text: 'part1' }] } as any,
      }),
      makeMsg('assistant', 'part2', {
        __turnId: 2,
        raw: { content: [{ type: 'text', text: 'part2' }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(1);
    expect(result[0].__turnId).toBe(2);
  });

  it('does not add __turnId when first message has none', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', 'part1', {
        raw: { content: [{ type: 'text', text: 'part1' }] } as any,
      }),
      makeMsg('assistant', 'part2', {
        raw: { content: [{ type: 'text', text: 'part2' }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(1);
    expect(result[0].__turnId).toBeUndefined();
  });

  it('does not merge across user messages', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', 'a1', { __turnId: 1 }),
      makeMsg('user', 'q'),
      makeMsg('assistant', 'a2', { __turnId: 2 }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(3);
    expect(result[0].__turnId).toBe(1);
    expect(result[2].__turnId).toBe(2);
  });

  it('does not merge assistant messages from different turns', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', 'first turn answer', {
        __turnId: 10,
        raw: { content: [{ type: 'text', text: 'first turn answer' }] } as any,
      }),
      makeMsg('assistant', 'second turn answer', {
        __turnId: 11,
        raw: { content: [{ type: 'text', text: 'second turn answer' }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(2);
    expect(result.map((message) => message.__turnId)).toEqual([10, 11]);
  });

  it('does not merge streaming message (has __turnId) with history message (no __turnId)', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', 'streaming turn', {
        __turnId: 5,
        raw: { content: [{ type: 'text', text: 'streaming turn' }] } as any,
      }),
      makeMsg('assistant', 'history message', {
        raw: { content: [{ type: 'text', text: 'history message' }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(2);
    expect(result[0].__turnId).toBe(5);
    expect(result[1].__turnId).toBeUndefined();
  });

  it('does not merge history message (no __turnId) with streaming message (has __turnId)', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', 'history message', {
        raw: { content: [{ type: 'text', text: 'history message' }] } as any,
      }),
      makeMsg('assistant', 'streaming turn', {
        __turnId: 5,
        raw: { content: [{ type: 'text', text: 'streaming turn' }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(2);
    expect(result[0].__turnId).toBeUndefined();
    expect(result[1].__turnId).toBe(5);
  });

  it('merges history messages without __turnId together', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', 'part1', {
        raw: { content: [{ type: 'text', text: 'part1' }] } as any,
      }),
      makeMsg('assistant', 'part2', {
        raw: { content: [{ type: 'text', text: 'part2' }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(1);
    expect(result[0].content).toBe('part1\npart2');
  });

  it('merges tool-only assistant messages across user tool_result boundaries', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', '', {
        raw: { content: [{ type: 'tool_use', id: 'tool-1', name: 'shell_command', input: { command: 'git status' } }] } as any,
      }),
      makeMsg('user', '[tool_result]', {
        raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] } as any,
      }),
      makeMsg('assistant', '', {
        raw: { content: [{ type: 'tool_use', id: 'tool-2', name: 'shell_command', input: { command: 'git diff --cached' } }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);

    expect(result).toHaveLength(1);
    const mergedRaw = result[0].raw as { content?: Array<{ type?: string; id?: string }> };
    expect(mergedRaw.content?.filter((block) => block.type === 'tool_use').map((block) => block.id)).toEqual(['tool-1', 'tool-2']);
  });

  // ---------------------------------------------------------------------------
  // hasToolUse + __turnId absence — tool_use merging behavior
  // ---------------------------------------------------------------------------

  it('merges tool_use with final answer for history messages (no __turnId)', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', '', {
        raw: { content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file' }] } as any,
      }),
      makeMsg('user', '[tool_result]', {
        raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'file content' }] } as any,
      }),
      makeMsg('assistant', 'final answer', {
        raw: { content: [{ type: 'text', text: 'final answer' }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    expect(result).toHaveLength(1);
    const mergedRaw = result[0].raw as { content?: Array<{ type?: string }> };
    expect(mergedRaw.content?.some((b) => b.type === 'tool_use')).toBe(true);
    expect(mergedRaw.content?.some((b) => b.type === 'text')).toBe(true);
  });

  it('keeps tool_use separated from final answer for streaming messages (has __turnId)', () => {
    const messages: ClaudeMessage[] = [
      makeMsg('assistant', '', {
        __turnId: 1,
        raw: { content: [{ type: 'tool_use', id: 'tool-1', name: 'read_file' }] } as any,
      }),
      makeMsg('user', '[tool_result]', {
        raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'file content' }] } as any,
      }),
      makeMsg('assistant', 'final answer', {
        __turnId: 1,
        raw: { content: [{ type: 'text', text: 'final answer' }] } as any,
      }),
    ];

    const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
    // Should have 2 assistant messages: tool_use block and final answer block
    // (user tool_result is skipped, but assistant blocks stay separated)
    expect(result.filter((m) => m.type === 'assistant')).toHaveLength(2);
  });

  it('merges same-turn __interTurn fragments across tool_use boundaries while isolating prior turns', () => {
    window.__lastStreamEndedTurnId = 1;
    window.__lastStreamEndedAt = Date.now();
    try {
      const messages: ClaudeMessage[] = [
        makeMsg('assistant', 'Main turn reply', {
          __turnId: 1,
          raw: { content: [{ type: 'text', text: 'Main turn reply' }] } as any,
        }),
        makeMsg('assistant', '', {
          __turnId: 2,
          __interTurn: true,
          raw: { content: [{ type: 'tool_use', id: 'tool-1', name: 'bash' }] } as any,
        }),
        makeMsg('user', '[tool_result]', {
          raw: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] } as any,
        }),
        makeMsg('assistant', 'Follow-up answer', {
          __turnId: 2,
          __interTurn: true,
          raw: { content: [{ type: 'text', text: 'Follow-up answer' }] } as any,
        }),
      ];

      const result = mergeConsecutiveAssistantMessages(messages, normalizeBlocks);
      expect(result).toHaveLength(2);
      expect(result[0].__turnId).toBe(1);
      expect(result[1].__turnId).toBe(2);
      const mergedBlocks = (result[1].raw as { content?: Array<{ type?: string }> }).content ?? [];
      expect(mergedBlocks.map((block) => block.type)).toEqual(['tool_use', 'text']);
    } finally {
      window.__lastStreamEndedTurnId = undefined;
      window.__lastStreamEndedAt = undefined;
    }
  });
});

// ---------------------------------------------------------------------------
// formatCommandForDisplay — CLI-aligned command message rendering
// ---------------------------------------------------------------------------

describe('formatCommandForDisplay', () => {
  it('returns null for text without command-message tag', () => {
    expect(formatCommandForDisplay('hello world')).toBeNull();
    expect(formatCommandForDisplay('<command-name>/clear</command-name>')).toBeNull();
  });

  it('returns Skill format when skill-format=true', () => {
    const text = '<command-message>opsx:ff</command-message><skill-format>true</skill-format>';
    expect(formatCommandForDisplay(text)).toBe('Skill(opsx:ff)');
  });

  it('returns Skill format with skill-format and no args', () => {
    const text = '<command-message>init</command-message>\n<skill-format>true</skill-format>';
    expect(formatCommandForDisplay(text)).toBe('Skill(init)');
  });

  it('returns slash format without skill-format', () => {
    const text = '<command-message>opsx:ff</command-message>';
    expect(formatCommandForDisplay(text)).toBe('/opsx:ff');
  });

  it('returns slash format with args', () => {
    const text = '<command-message>opsx:ff</command-message><command-args>hello there</command-args>';
    expect(formatCommandForDisplay(text)).toBe('/opsx:ff hello there');
  });

  it('returns slash format without args when command-args is empty', () => {
    const text = '<command-message>clear</command-message><command-args></command-args>';
    expect(formatCommandForDisplay(text)).toBe('/clear');
  });

  it('handles multiline XML content', () => {
    const text = `<command-message>opsx:ff</command-message>
<command-args>hello world</command-args>`;
    expect(formatCommandForDisplay(text)).toBe('/opsx:ff hello world');
  });

  it('trims whitespace from extracted content', () => {
    const text = '<command-message>  opsx:ff  </command-message><command-args>  hello  </command-args>';
    expect(formatCommandForDisplay(text)).toBe('/opsx:ff hello');
  });
});

// ---------------------------------------------------------------------------
// formatCommandForResubmit — CLI-aligned copy/resubmit behavior
// ---------------------------------------------------------------------------

describe('formatCommandForResubmit', () => {
  it('returns null for text without command-name tag', () => {
    expect(formatCommandForResubmit('hello world')).toBeNull();
    expect(formatCommandForResubmit('<command-message>opsx:ff</command-message>')).toBeNull();
  });

  it('returns command-name with args', () => {
    const text = '<command-name>/opsx:ff</command-name><command-args>hello</command-args>';
    expect(formatCommandForResubmit(text)).toBe('/opsx:ff hello');
  });

  it('returns command-name without args', () => {
    const text = '<command-name>/clear</command-name>';
    expect(formatCommandForResubmit(text)).toBe('/clear');
  });

  it('command-name already contains the / prefix', () => {
    const text = '<command-name>/review</command-name><command-args>code</command-args>';
    expect(formatCommandForResubmit(text)).toBe('/review code');
  });

  it('handles multiline XML content', () => {
    const text = `<command-name>/opsx:ff</command-name>
<command-args>hello world</command-args>`;
    expect(formatCommandForResubmit(text)).toBe('/opsx:ff hello world');
  });
});

// ---------------------------------------------------------------------------
// formatTaskNotificationForDisplay — CLI-aligned task notification rendering
// ---------------------------------------------------------------------------

describe('formatTaskNotificationForDisplay', () => {
  it('returns null for text without summary tag', () => {
    expect(formatTaskNotificationForDisplay('<task-notification><status>completed</status></task-notification>')).toBeNull();
    expect(formatTaskNotificationForDisplay('hello world')).toBeNull();
  });

  it('returns ● summary with completed status', () => {
    const text = '<task-notification><status>completed</status><summary>Review finished</summary></task-notification>';
    const result = formatTaskNotificationForDisplay(text);
    expect(result).toEqual({
      icon: '●',
      summary: 'Review finished',
      status: 'completed',
    });
  });

  it('returns ● summary with failed status', () => {
    const text = '<task-notification><status>failed</status><summary>Connection error</summary></task-notification>';
    const result = formatTaskNotificationForDisplay(text);
    expect(result).toEqual({
      icon: '●',
      summary: 'Connection error',
      status: 'failed',
    });
  });

  it('returns ● summary with killed status', () => {
    const text = '<task-notification><status>killed</status><summary>User cancelled</summary></task-notification>';
    const result = formatTaskNotificationForDisplay(text);
    expect(result).toEqual({
      icon: '●',
      summary: 'User cancelled',
      status: 'killed',
    });
  });

  it('defaults to completed status when status tag missing', () => {
    const text = '<task-notification><summary>Task done</summary></task-notification>';
    const result = formatTaskNotificationForDisplay(text);
    expect(result).toEqual({
      icon: '●',
      summary: 'Task done',
      status: 'completed',
    });
  });

  it('trims whitespace from summary', () => {
    const text = '<task-notification><status>completed</status><summary>  Task done  </summary></task-notification>';
    const result = formatTaskNotificationForDisplay(text);
    expect(result?.summary).toBe('Task done');
  });

  it('handles actual SDK format with task-id, result, usage tags', () => {
    // Actual SDK format from JSONL: task-id, tool-use-id, output-file, status, summary, result, usage
    const text = `<task-notification>
<task-id>a31e69ffd788b2055</task-id>
<tool-use-id>toolu_tool-62921666a9104a878d13f7aa038f05af</tool-use-id>
<output-file>C:\\Users\\test\\output.file</output-file>
<status>completed</status>
<summary>Agent "分析仓库结构" completed</summary>
<result>## 仓库分析报告\n\n详细内容...</result>
<usage><total_tokens>19874</total_tokens><tool_uses>12</tool_uses><duration_ms>19665</duration_ms></usage>
</task-notification>`;
    const result = formatTaskNotificationForDisplay(text);
    expect(result).toEqual({
      icon: '●',
      summary: 'Agent "分析仓库结构" completed',
      status: 'completed',
    });
  });
});

// ---------------------------------------------------------------------------
// TASK_STATUS_COLORS — status color mapping
// ---------------------------------------------------------------------------

describe('TASK_STATUS_COLORS', () => {
  it('maps completed to success', () => {
    expect(TASK_STATUS_COLORS['completed']).toBe('success');
  });

  it('maps failed to error', () => {
    expect(TASK_STATUS_COLORS['failed']).toBe('error');
  });

  it('maps killed to warning', () => {
    expect(TASK_STATUS_COLORS['killed']).toBe('warning');
  });

  it('maps stopped to text', () => {
    expect(TASK_STATUS_COLORS['stopped']).toBe('text');
  });
});

// ---------------------------------------------------------------------------
// Tag detection helpers
// ---------------------------------------------------------------------------

describe('hasCommandMessageTag', () => {
  it('returns true for text with command-message tag', () => {
    expect(hasCommandMessageTag('<command-message>test</command-message>')).toBe(true);
  });

  it('returns false for text without command-message tag', () => {
    expect(hasCommandMessageTag('<command-name>/test</command-name>')).toBe(false);
    expect(hasCommandMessageTag('hello world')).toBe(false);
  });

  it('returns false for empty text', () => {
    expect(hasCommandMessageTag('')).toBe(false);
    expect(hasCommandMessageTag(null as any)).toBe(false);
  });
});

describe('hasTaskNotificationTag', () => {
  it('returns true for text with task-notification tag', () => {
    expect(hasTaskNotificationTag('<task-notification><status>completed</status></task-notification>')).toBe(true);
  });

  it('returns false for text without task-notification tag', () => {
    expect(hasTaskNotificationTag('hello world')).toBe(false);
  });

  it('returns false for empty text', () => {
    expect(hasTaskNotificationTag('')).toBe(false);
    expect(hasTaskNotificationTag(null as any)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isTaskNotificationOnlyMessage — detect task-notification user messages
// ---------------------------------------------------------------------------

describe('isTaskNotificationOnlyMessage', () => {
  it('returns false for non-user messages', () => {
    const msg: ClaudeMessage = {
      type: 'assistant',
      content: '<task-notification><summary>done</summary></task-notification>',
      timestamp: '1',
    };
    expect(isTaskNotificationOnlyMessage(msg)).toBe(false);
  });

  it('returns true when message.content has task-notification tag', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '<task-notification><status>completed</status><summary>done</summary></task-notification>',
      timestamp: '1',
    };
    expect(isTaskNotificationOnlyMessage(msg)).toBe(true);
  });

  it('returns true when raw.content array has task-notification text block', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '',
      timestamp: '1',
      raw: {
        content: [
          { type: 'text', text: '<task-notification><summary>task done</summary></task-notification>' },
        ],
      },
    };
    expect(isTaskNotificationOnlyMessage(msg)).toBe(true);
  });

  it('returns true when raw.message.content string has task-notification', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '',
      timestamp: '1',
      raw: {
        message: {
          content: '<task-notification><summary>hello</summary></task-notification>',
        },
      },
    };
    expect(isTaskNotificationOnlyMessage(msg)).toBe(true);
  });

  it('returns true when raw.message.content array has task-notification', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '',
      timestamp: '1',
      raw: {
        message: {
          content: [
            { type: 'text', text: '<task-notification><summary>hey</summary></task-notification>' },
          ],
        },
      },
    };
    expect(isTaskNotificationOnlyMessage(msg)).toBe(true);
  });

  it('returns false when no task-notification tag found', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'hello world',
      timestamp: '1',
    };
    expect(isTaskNotificationOnlyMessage(msg)).toBe(false);
  });

  it('returns false when raw is undefined', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'normal message',
      timestamp: '1',
      raw: undefined,
    };
    expect(isTaskNotificationOnlyMessage(msg)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// hasNonHumanOrigin — detect synthetic messages via origin.kind
// ---------------------------------------------------------------------------

describe('hasNonHumanOrigin', () => {
  it('returns false for non-user messages', () => {
    const msg: ClaudeMessage = {
      type: 'assistant',
      content: 'hello',
      timestamp: '1',
      raw: { origin: { kind: 'task-notification' } },
    };
    expect(hasNonHumanOrigin(msg)).toBe(false);
  });

  it('returns true for user message with origin.kind = task-notification', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'notification',
      timestamp: '1',
      raw: { origin: { kind: 'task-notification' } },
    };
    expect(hasNonHumanOrigin(msg)).toBe(true);
  });

  it('returns true for user message with origin.kind = hook', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'hook msg',
      timestamp: '1',
      raw: { origin: { kind: 'hook' } },
    };
    expect(hasNonHumanOrigin(msg)).toBe(true);
  });

  it('returns false for user message with origin.kind = human', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'hi',
      timestamp: '1',
      raw: { origin: { kind: 'human' } },
    };
    expect(hasNonHumanOrigin(msg)).toBe(false);
  });

  it('returns false when raw has no origin field', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'hi',
      timestamp: '1',
      raw: { content: 'hi' },
    };
    expect(hasNonHumanOrigin(msg)).toBe(false);
  });

  it('returns false when raw is undefined', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'hi',
      timestamp: '1',
      raw: undefined,
    };
    expect(hasNonHumanOrigin(msg)).toBe(false);
  });
});

describe('transcript text and visibility', () => {
  const t = ((key: string) => key) as Parameters<typeof getMessageText>[2];
  const display = (message: ClaudeMessage) => getMessageText(message, text => text, t);
  const stdout = '<local-command-stdout>Compacted</local-command-stdout>';
  const text = (value: string) => ({ type: 'text' as const, text: value });

  it('prefers top-level display text, then flat blocks, then nested blocks', () => {
    const raw = {
      content: [text('first'), { type: 'thinking' as const, thinking: 'private' }, text(''), text('last')],
      message: { content: [text(stdout)] },
    };
    const message = makeMsg('user', '', { raw });
    expect(display({ ...message, content: 'label' })).toBe('label');
    expect(display(message)).toBe('first\n\nlast');
    expect(shouldShowMessage(message, display, () => null, t)).toBe(true);
    const nested = makeMsg('user', '', { raw: { message: raw.message } });
    expect(display(nested)).toBe(stdout);
    expect(shouldShowMessage(nested, display, () => null, t)).toBe(false);
  });

  it('distinguishes missing content from explicitly empty flat payloads', () => {
    expect(display(makeMsg('user', ''))).toBe('(chat.emptyMessage)');
    for (const content of ['', []]) {
      expect(display(makeMsg('user', '', { raw: { content, message: { content: [text('ignored')] } } }))).toBe('');
    }
  });

  it('checks nested strings for command tags without using them as display text', () => {
    const msg = makeMsg('user', '', { raw: { message: { content: stdout } } });
    expect(display(msg)).toBe('(chat.emptyMessage)');
    expect(shouldShowMessage(msg, () => 'fallback', () => null, t)).toBe(false);
    expect(shouldShowMessage({ ...msg, type: 'assistant' }, display, () => null, t)).toBe(true);
  });
});

describe('shouldShowMessage', () => {
  const mockGetMessageText = (msg: ClaudeMessage) => msg.content || '';
  const mockNormalizeBlocks = () => null;
  const mockT = ((key: string) => key) as any;

  it('skips unused assistant display strings and placeholder translations on ordinary history', () => {
    let displayReads = 0;
    let translations = 0;
    const getText = (message: ClaudeMessage) => {
      displayReads++;
      return message.content ?? '';
    };
    const translate = ((key: string) => { translations++; return key; }) as typeof mockT;
    let visible = 0;
    for (let i = 0; i < 1000; i++) {
      for (const type of ['assistant', 'user'] as const) {
        if (shouldShowMessage({ type, content: type + i }, getText, mockNormalizeBlocks, translate)) visible++;
      }
    }
    expect(visible).toBe(2000);
    expect({ displayReads, translations }).toEqual({ displayReads: 1000, translations: 0 });
  });

  it.each(['user', 'error'] as const)('checks localized placeholders and real blocks for %s', type => {
    for (const content of ['(chat.emptyMessage)', '(chat.parseError)']) {
      expect(shouldShowMessage({ type, content }, mockGetMessageText, mockNormalizeBlocks, mockT)).toBe(false);
      expect(shouldShowMessage({ type, content }, mockGetMessageText, () => [{ type: 'text', text: 'visible' }], mockT)).toBe(true);
    }
    expect(shouldShowMessage({ type, content: '(actual prompt)' }, mockGetMessageText, mockNormalizeBlocks, mockT)).toBe(true);
  });

  it('filters toolUseResult messages', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'some content',
      timestamp: '1',
      raw: { toolUseResult: true },
    };
    expect(shouldShowMessage(msg, mockGetMessageText, mockNormalizeBlocks, mockT)).toBe(false);
  });

  it('filters isCompactSummary messages', () => {
    const msg: ClaudeMessage = {
      type: 'assistant',
      content: 'summary content',
      timestamp: '1',
      raw: { isCompactSummary: true },
    };
    expect(shouldShowMessage(msg, mockGetMessageText, mockNormalizeBlocks, mockT)).toBe(false);
  });

  it('does not filter messages without toolUseResult or isCompactSummary', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'normal message',
      timestamp: '1',
      raw: { content: 'normal message' },
    };
    expect(shouldShowMessage(msg, mockGetMessageText, mockNormalizeBlocks, mockT)).toBe(true);
  });

  it('filters isMeta messages', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'meta content',
      timestamp: '1',
      raw: { isMeta: true },
    };
    expect(shouldShowMessage(msg, mockGetMessageText, mockNormalizeBlocks, mockT)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Compact notification detection
// ---------------------------------------------------------------------------

describe('isCompactCommandMessage', () => {
  it('returns true for message with <command-name>/compact in raw.content string', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '',
      timestamp: '1',
      raw: {
        message: {
          content: '<command-name>/compact</command-name><command-message>compact</command-message>',
        },
      },
    };
    expect(isCompactCommandMessage(msg)).toBe(true);
  });

  it('returns true for message with <command-name>/compact with args', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '',
      timestamp: '1',
      raw: {
        content: '<command-name>/compact</command-name><command-args>注意保留cli源码地址</command-args>',
      },
    };
    expect(isCompactCommandMessage(msg)).toBe(true);
  });

  it('returns false for message with other command', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '',
      timestamp: '1',
      raw: {
        message: {
          content: '<command-name>/aimax:auto</command-name><command-message>aimax:auto</command-message>',
        },
      },
    };
    expect(isCompactCommandMessage(msg)).toBe(false);
  });

  it('returns false for non-user messages', () => {
    const msg: ClaudeMessage = {
      type: 'assistant',
      content: '<command-name>/compact</command-name>',
      timestamp: '1',
    };
    expect(isCompactCommandMessage(msg)).toBe(false);
  });

  it('returns false when raw is undefined and content is not /compact', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'hello',
      timestamp: '1',
    };
    expect(isCompactCommandMessage(msg)).toBe(false);
  });

  it('does not detect optimistic /compact command by content (no XML tags)', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '/compact',
      timestamp: '1',
    };
    expect(isCompactCommandMessage(msg)).toBe(false);
  });

  it('detects /compact in raw.content array of text blocks', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '',
      timestamp: '1',
      raw: {
        content: [
          { type: 'text', text: '<command-name>/compact</command-name><command-message>compact</command-message>' },
        ],
      },
    };
    expect(isCompactCommandMessage(msg)).toBe(true);
  });

  it('does not detect optimistic /compact with arguments by content (no XML tags)', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '/compact --verbose',
      timestamp: '1',
    };
    expect(isCompactCommandMessage(msg)).toBe(false);
  });

  it('does not match non-compact content without XML tags', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: '/compactextra',
      timestamp: '1',
    };
    expect(isCompactCommandMessage(msg)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// formatCommandForResubmit — real CLI tag order (command-name → command-message
// → command-args). A combined regex used to require args to IMMEDIATELY follow
// the name, silently dropping them from copy/export.
// ---------------------------------------------------------------------------

describe('formatCommandForResubmit — name → message → args tag order', () => {
  it('extracts args when <command-message> sits between name and args', () => {
    const text = '<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>ultracode</command-args>';
    expect(formatCommandForResubmit(text)).toBe('/effort ultracode');
  });

  it('extracts multi-word args in the real order', () => {
    const text = '<command-name>/plugin</command-name>\n<command-message>plugin</command-message>\n<command-args>marketplace list</command-args>';
    expect(formatCommandForResubmit(text)).toBe('/plugin marketplace list');
  });

  it('extracts multiline args bodies (e.g. /compact instructions)', () => {
    const text = '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args>keep the source paths\nand the test counts</command-args>';
    expect(formatCommandForResubmit(text)).toBe('/compact keep the source paths\nand the test counts');
  });

  it('still supports the message-first order', () => {
    const text = '<command-message>effort</command-message>\n<command-name>/effort</command-name>\n<command-args>ultracode</command-args>';
    expect(formatCommandForResubmit(text)).toBe('/effort ultracode');
  });
});

describe('formatCommandForDisplay — tag order tolerance', () => {
  it('renders args when command-name precedes command-message (real CLI order)', () => {
    const text = '<command-name>/effort</command-name>\n<command-message>effort</command-message>\n<command-args>ultracode</command-args>';
    expect(formatCommandForDisplay(text)).toBe('/effort ultracode');
  });

  it('renders skill format regardless of tag position', () => {
    const text = '<skill-format>true</skill-format>\n<command-message>opsx:ff</command-message>';
    expect(formatCommandForDisplay(text)).toBe('Skill(opsx:ff)');
  });
});

// ---------------------------------------------------------------------------
// formatTaskNotificationForDisplay — <event> payload (monitor notifications)
// ---------------------------------------------------------------------------

describe('formatTaskNotificationForDisplay — <event> payload', () => {
  it('returns the event body as detail for status-less monitor events', () => {
    const text = '<task-notification>\n<task-id>bkvs4037z</task-id>\n<summary>Monitor event: "verify gate exit + result"</summary>\n<event>2026-07-13 14:14:23.887 [main] ERROR c.k.p.s.StatusClient - Failed to check branch status 123456\nEXIT=</event>\n</task-notification>';
    const result = formatTaskNotificationForDisplay(text);
    expect(result?.summary).toBe('Monitor event: "verify gate exit + result"');
    expect(result?.status).toBe('completed');
    expect(result?.detail).toBe('2026-07-13 14:14:23.887 [main] ERROR c.k.p.s.StatusClient - Failed to check branch status 123456\nEXIT=');
  });

  it('returns detail together with an explicit status', () => {
    const text = '<task-notification><status>failed</status><summary>Build watch</summary><event>[ERROR] compilation failed</event></task-notification>';
    const result = formatTaskNotificationForDisplay(text);
    expect(result?.status).toBe('failed');
    expect(result?.detail).toBe('[ERROR] compilation failed');
  });

  it('omits detail when there is no event tag', () => {
    const text = '<task-notification><status>completed</status><summary>Review finished</summary></task-notification>';
    const result = formatTaskNotificationForDisplay(text);
    expect(result?.detail).toBeUndefined();
  });

  it('propagates detail into the task_notification content block', () => {
    const text = '<task-notification><summary>Monitor event</summary><event>[INFO] BUILD SUCCESS</event></task-notification>';
    const block = createTaskNotificationBlock(text);
    expect(block).toMatchObject({ type: 'task_notification', summary: 'Monitor event', detail: '[INFO] BUILD SUCCESS' });
  });
});

// ---------------------------------------------------------------------------
// attachCompactBoundaryMetadata — pairing the compact_boundary system line with
// the compact-summary user line (real two-line transcript shape)
// ---------------------------------------------------------------------------

describe('attachCompactBoundaryMetadata', () => {
  // Mirrors the real JSONL pair: a type:'system', subtype:'compact_boundary'
  // line carrying compactMetadata, immediately followed by the summary line.
  const boundaryMessage = (): ClaudeMessage => ({
    type: 'system',
    content: 'Conversation compacted',
    raw: {
      type: 'system',
      subtype: 'compact_boundary',
      content: 'Conversation compacted',
      isMeta: false,
      compactMetadata: {
        trigger: 'manual',
        preTokens: 524835,
        durationMs: 109542,
        postTokens: 14582,
        preCompactDiscoveredTools: ['TaskCreate', 'TaskUpdate'],
      },
    } as ClaudeMessage['raw'],
  });

  const summaryMessage = (): ClaudeMessage => ({
    type: 'user',
    content: '',
    raw: {
      type: 'user',
      isCompactSummary: true,
      message: { role: 'user', content: 'This session is being continued from a previous conversation…' },
    } as ClaudeMessage['raw'],
  });

  it('attaches compactMetadata to the following compact-summary message and drops the boundary line', () => {
    const other = makeMsg('user', 'hello');
    const result = attachCompactBoundaryMetadata([other, boundaryMessage(), summaryMessage()]);

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(other);
    const raw = result[1].raw as Record<string, unknown>;
    expect(raw.isCompactSummary).toBe(true);
    expect(raw.compactMetadata).toMatchObject({
      trigger: 'manual',
      preTokens: 524835,
      postTokens: 14582,
      durationMs: 109542,
    });
  });

  it('returns the same array reference when no boundary line is present', () => {
    const messages = [makeMsg('user', 'hello'), makeMsg('assistant', 'hi')];
    expect(attachCompactBoundaryMetadata(messages)).toBe(messages);
  });

  it('does not overwrite metadata the summary already carries', () => {
    const summary = summaryMessage();
    (summary.raw as Record<string, unknown>).compactMetadata = { trigger: 'auto', preTokens: 1 };
    const result = attachCompactBoundaryMetadata([boundaryMessage(), summary]);

    expect(result).toHaveLength(1);
    expect((result[0].raw as Record<string, unknown>).compactMetadata).toMatchObject({ trigger: 'auto', preTokens: 1 });
  });

  it('preserves legacy details and fills missing dates on consecutive summary cards', () => {
    const first = '2025-12-02T02:01:00Z';
    const second = 1764727260000;
    const boundary = (timestamp: string | number): ClaudeMessage => ({
      type: 'system', raw: { subtype: 'compact_boundary', timestamp },
    });
    const legacy = { messagesSummarized: 17, direction: 'from', userContext: 'Keep API notes' };
    const messages = attachCompactBoundaryMetadata([
      boundary(first),
      { type: 'user', raw: { isCompactSummary: true, summarizeMetadata: legacy } },
      boundary(second),
      { type: 'user', raw: { isCompactSummary: true, compactMetadata: { preTokens: 13700 } } },
    ]);
    const cards = messages.map(row => getContentBlocks({ ...row, type: 'notification' }, () => [], text => text)[0]);
    expect(cards).toMatchObject([
      { title: 'chat.compactSummary.summarizedConversation', metadata: { ...legacy, timestamp: first } },
      { metadata: { preTokens: 13700, timestamp: second } },
    ]);
    expect(legacy).not.toHaveProperty('timestamp');
  });

  it('retains a valid embedded time and source when the boundary also has a timestamp', () => {
    const summary: ClaudeMessage = { type: 'user', raw: {
      isCompactSummary: true, compactMetadata: { timestamp: 1707177660123, timestampSource: 'item' },
    } };
    const boundary: ClaudeMessage = { type: 'system', raw: {
      subtype: 'compact_boundary', timestamp: '2025-12-02T02:01:00Z',
    } };
    expect(attachCompactBoundaryMetadata([boundary, summary])[0]).toBe(summary);
  });

  it('reuses a dated pair on a full projection and invalidates it on re-pairing', () => {
    const cache = new WeakMap();
    const summary = summaryMessage();
    const stats = { preTokens: 8000 };
    const boundary = (timestamp: number): ClaudeMessage => ({
      type: 'system', raw: { subtype: 'compact_boundary', compactMetadata: stats, timestamp },
    });
    const original = boundary(1707177660123);
    const [paired] = attachCompactBoundaryMetadata([original, summary], cache);
    expect(attachCompactBoundaryMetadata([original, summary, makeMsg('user', 'next')], cache)[0]).toBe(paired);
    const [changed] = attachCompactBoundaryMetadata([boundary(1764524100456), summary], cache);
    expect(changed.raw).toMatchObject({ compactMetadata: { ...stats, timestamp: 1764524100456 } });
    expect(stats).not.toHaveProperty('timestamp');
  });

  it('pairs across intermediate messages between boundary and summary', () => {
    const between = makeMsg('assistant', 'unrelated');
    const result = attachCompactBoundaryMetadata([boundaryMessage(), between, summaryMessage()]);

    expect(result).toHaveLength(2);
    expect(result[0]).toBe(between);
    expect((result[1].raw as Record<string, unknown>).compactMetadata).toMatchObject({ trigger: 'manual' });
  });

  it('does not reuse stats from an earlier compaction after a newer boundary', () => {
    const newerBoundary: ClaudeMessage = {
      type: 'system',
      content: '',
      raw: { type: 'system', subtype: 'compact_boundary' },
    };
    const summary = summaryMessage();
    expect(attachCompactBoundaryMetadata([boundaryMessage(), newerBoundary, summary])).toEqual([summary]);
  });
});

// ---------------------------------------------------------------------------
// getContentBlocks — compact summary metadata subtitle wiring
// ---------------------------------------------------------------------------

describe('getContentBlocks — compact summary compactMetadata', () => {
  const normalizeBlocksFn = () => null;
  const localizeMessage = (text: string) => text;

  it('renders legacy compact notifications with their original header and ordered output', () => {
    const items = ['First', 'Second'].map(text => ({ type: 'stdout', text }));
    const message = makeMsg('compact_notification', '/compact keep examples', { raw: { compactItems: items } });
    expect(getContentBlocks(message, normalizeBlocksFn, localizeMessage)).toEqual([
      { type: 'compact_notification', headerText: '/compact keep examples', items },
    ]);
    expect(getContentBlocks(makeMsg('compact_notification', ''), normalizeBlocksFn, localizeMessage))
      .toEqual([{ type: 'compact_notification', headerText: '', items: [] }]);
  });

  it('reads summary prose from nested blocks and falls back to the label when there is none', () => {
    const raw = { isCompactSummary: true, content: 'ignored flat text' };
    const message = makeMsg('notification', 'fallback', { raw: { ...raw, message: { content: [
      { type: 'text', text: 'one' }, { type: 'tool_use', name: 'Read' }, { type: 'text', text: 'two' },
    ] } } });
    expect(getContentBlocks(message, normalizeBlocksFn, localizeMessage)[0])
      .toMatchObject({ type: 'compact_summary', content: 'one\ntwo' });
    expect(getContentBlocks({ ...message, raw }, normalizeBlocksFn, localizeMessage)[0])
      .toMatchObject({ type: 'compact_summary', content: 'fallback' });
  });

  it.each([0, false])('preserves the summary fallback for legacy text value %s', text => {
    const message = makeMsg('notification', 'fallback', {
      raw: { isCompactSummary: true, message: { content: [{ type: 'text', text: text as unknown as string }] } },
    });
    expect(getContentBlocks(message, normalizeBlocksFn, localizeMessage)[0])
      .toMatchObject({ type: 'compact_summary', content: 'fallback' });
  });

  it('exposes compactMetadata as the compact_summary block metadata', () => {
    const message: ClaudeMessage = {
      type: 'notification',
      content: '',
      raw: {
        type: 'user',
        isCompactSummary: true,
        compactMetadata: { trigger: 'manual', preTokens: 524835, postTokens: 14582, durationMs: 109542 },
        message: { role: 'user', content: 'This session is being continued…' },
      } as ClaudeMessage['raw'],
    };

    const blocks = getContentBlocks(message, normalizeBlocksFn, localizeMessage);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      type: 'compact_summary',
      content: 'This session is being continued…',
      metadata: { trigger: 'manual', preTokens: 524835, postTokens: 14582, durationMs: 109542 },
    });
  });

  it('still honors the legacy summarizeMetadata shape', () => {
    const message: ClaudeMessage = {
      type: 'notification',
      content: '',
      raw: {
        type: 'user',
        isCompactSummary: true,
        summarizeMetadata: { messagesSummarized: 12, direction: 'up_to' },
        message: { role: 'user', content: 'summary' },
      } as ClaudeMessage['raw'],
    };

    const blocks = getContentBlocks(message, normalizeBlocksFn, localizeMessage);
    expect(blocks[0]).toMatchObject({
      type: 'compact_summary',
      title: 'chat.compactSummary.summarizedConversation',
      metadata: { messagesSummarized: 12 },
    });
  });
});
