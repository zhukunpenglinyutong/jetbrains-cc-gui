import { describe, expect, it } from 'vitest';
import type { MutableRefObject } from 'react';
import type { ClaudeMessage } from '../../../types';
import {
  OPTIMISTIC_MESSAGE_TIME_WINDOW,
  appendOptimisticMessageIfMissing,
  ensureStreamingAssistantInList,
  getStreamEndHandlingMode,
  getRawUuid,
  getMessageTimestampMs,
  chooseEndedStreamingContent,
  ensureRawTextCovers,
  hasOverlappingUserIdentity,
  mergeRawBlocksForFinalization,
  STRUCTURAL_BLOCK_TYPES,
  preserveLastAssistantIdentity,
  preserveLatestMessagesOnShrink,
  preserveMessageIdentity,
  preserveStreamingAssistantContent,
  reconcileCompactionRows,
  sliceBackendPrefix,
  sliceBackendWindow,
  stripDuplicateTrailingToolMessages,
  stripUuidFromRaw,
} from '../messageSync';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const ref = <T>(value: T): MutableRefObject<T> => ({ current: value });

const findLastAssistantIndex = (msgs: ClaudeMessage[]): number =>
  msgs.reduce((acc, m, i) => (m.type === 'assistant' ? i : acc), -1);

const patchAssistantForStreaming = (msg: ClaudeMessage): ClaudeMessage => ({
  ...msg,
  isStreaming: true,
});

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

const makeUserMsg = (content: string, extra?: Partial<ClaudeMessage>) =>
  makeMsg('user', content, extra);

const makeAssistantMsg = (content: string, extra?: Partial<ClaudeMessage>) =>
  makeMsg('assistant', content, extra);

// ---------------------------------------------------------------------------
// getStreamEndHandlingMode
// ---------------------------------------------------------------------------

describe('getStreamEndHandlingMode', () => {
  it('uses full finalize when streaming is active', () => {
    expect(getStreamEndHandlingMode('codex', true, 0)).toBe('full');
  });

  it('uses full finalize when a turn id is still present', () => {
    expect(getStreamEndHandlingMode('codex', false, 7)).toBe('full');
  });

  it('uses minimal finalize for Codex and CLI providers when stream start was lost', () => {
    expect(getStreamEndHandlingMode('codex', false, 0)).toBe('minimal');
    expect(getStreamEndHandlingMode('gemini', false, 0)).toBe('minimal');
  });

  it('skips finalize for non-Codex providers when no stream is active', () => {
    expect(getStreamEndHandlingMode('claude', false, 0)).toBe('skip');
  });
});

// ---------------------------------------------------------------------------
// getMessageTimestampMs
// ---------------------------------------------------------------------------

describe('getMessageTimestampMs', () => {
  it('extracts timestamp from ISO string in raw.timestamp', () => {
    const isoTimestamp = '2024-01-01T10:00:00.000Z';
    const expectedMs = new Date(isoTimestamp).getTime();
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'test',
      raw: { timestamp: isoTimestamp },
    };
    expect(getMessageTimestampMs(msg)).toBe(expectedMs);
  });

  it('extracts timestamp from number in raw.timestamp', () => {
    const msTimestamp = Date.now();
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'test',
      raw: { timestamp: msTimestamp },
    };
    expect(getMessageTimestampMs(msg)).toBe(msTimestamp);
  });

  it('extracts timestamp from ISO string in message.timestamp', () => {
    const isoTimestamp = '2024-01-01T10:00:00.000Z';
    const expectedMs = new Date(isoTimestamp).getTime();
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'test',
      timestamp: isoTimestamp,
    };
    expect(getMessageTimestampMs(msg)).toBe(expectedMs);
  });

  it('extracts timestamp from number in message.timestamp', () => {
    const msTimestamp = Date.now();
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'test',
      timestamp: msTimestamp as unknown as string, // TypeScript type hack
    };
    expect(getMessageTimestampMs(msg)).toBe(msTimestamp);
  });

  it('prefers raw.timestamp over message.timestamp', () => {
    const rawTimestamp = Date.now();
    const msgTimestamp = rawTimestamp - 10000;
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'test',
      timestamp: msgTimestamp as unknown as string,
      raw: { timestamp: rawTimestamp },
    };
    expect(getMessageTimestampMs(msg)).toBe(rawTimestamp);
  });

  it('returns undefined when no valid timestamp found', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'test',
    };
    expect(getMessageTimestampMs(msg)).toBeUndefined();
  });

  it('returns undefined for invalid ISO string', () => {
    const msg: ClaudeMessage = {
      type: 'user',
      content: 'test',
      timestamp: 'invalid-date',
    };
    expect(getMessageTimestampMs(msg)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// getRawUuid
// ---------------------------------------------------------------------------

describe('getRawUuid', () => {
  it('returns undefined when msg is undefined', () => {
    expect(getRawUuid(undefined)).toBeUndefined();
  });

  it('returns undefined when msg has no raw field', () => {
    expect(getRawUuid(makeUserMsg('hello'))).toBeUndefined();
  });

  it('returns undefined when raw is a string (not an object)', () => {
    const msg: ClaudeMessage = { ...makeUserMsg('hello'), raw: 'plain-string' as any };
    expect(getRawUuid(msg)).toBeUndefined();
  });

  it('returns undefined when raw.uuid is not a string', () => {
    const msg: ClaudeMessage = { ...makeUserMsg('hello'), raw: { uuid: 42 } as any };
    expect(getRawUuid(msg)).toBeUndefined();
  });

  it('returns uuid string when present', () => {
    const msg: ClaudeMessage = { ...makeUserMsg('hello'), raw: { uuid: 'abc-123' } as any };
    expect(getRawUuid(msg)).toBe('abc-123');
  });
});

// ---------------------------------------------------------------------------
// stripUuidFromRaw
// ---------------------------------------------------------------------------

describe('stripUuidFromRaw', () => {
  it('returns null as-is', () => {
    expect(stripUuidFromRaw(null)).toBeNull();
  });

  it('returns undefined as-is', () => {
    expect(stripUuidFromRaw(undefined)).toBeUndefined();
  });

  it('returns string as-is', () => {
    expect(stripUuidFromRaw('plain')).toBe('plain');
  });

  it('returns object unchanged when uuid is absent', () => {
    const raw = { message: { content: 'hi' } };
    expect(stripUuidFromRaw(raw)).toBe(raw);
  });

  it('removes uuid from object and keeps all other properties', () => {
    const raw = { uuid: 'abc-123', message: 'content', extra: 42 };
    const result = stripUuidFromRaw(raw) as Record<string, unknown>;
    expect(result).not.toHaveProperty('uuid');
    expect(result.message).toBe('content');
    expect(result.extra).toBe(42);
  });
});

// ---------------------------------------------------------------------------
// preserveMessageIdentity
// ---------------------------------------------------------------------------

describe('preserveMessageIdentity', () => {
  it('returns nextMsg unchanged when prevMsg is undefined', () => {
    const next = makeUserMsg('hello');
    expect(preserveMessageIdentity(undefined, next)).toBe(next);
  });

  it('returns nextMsg unchanged when prevMsg has no timestamp', () => {
    const prev = { ...makeUserMsg('prev'), timestamp: undefined };
    const next = makeUserMsg('next');
    expect(preserveMessageIdentity(prev as ClaudeMessage, next)).toBe(next);
  });

  it('returns nextMsg unchanged when types differ', () => {
    const prev = makeUserMsg('prev');
    const next = makeAssistantMsg('next');
    expect(preserveMessageIdentity(prev, next)).toBe(next);
  });

  it('preserves prevMsg timestamp into nextMsg when they differ', () => {
    const prevTimestamp = '2024-01-01T00:00:00.000Z';
    const prev = makeUserMsg('prev', { timestamp: prevTimestamp });
    const next = makeUserMsg('next', { timestamp: '2024-02-01T00:00:00.000Z' });
    const result = preserveMessageIdentity(prev, next);
    expect(result.timestamp).toBe(prevTimestamp);
    expect(result.content).toBe('next');
  });

  it('returns same object reference when timestamps already match', () => {
    const ts = '2024-01-01T00:00:00.000Z';
    const prev = makeUserMsg('prev', { timestamp: ts });
    const next = makeUserMsg('next', { timestamp: ts });
    const result = preserveMessageIdentity(prev, next);
    expect(result.timestamp).toBe(ts);
  });

  it('strips uuid from nextMsg when prev has no uuid but next does', () => {
    const prev = makeUserMsg('prev');
    const next: ClaudeMessage = {
      ...makeUserMsg('next'),
      raw: { uuid: 'should-be-stripped', content: 'data' } as any,
    };
    const result = preserveMessageIdentity(prev, next);
    expect(getRawUuid(result)).toBeUndefined();
    expect((result.raw as any)?.content).toBe('data');
  });

  it('does not strip uuid when prev also has uuid', () => {
    const prevUuid = 'prev-uuid';
    const nextUuid = 'next-uuid';
    const prev: ClaudeMessage = {
      ...makeUserMsg('prev'),
      raw: { uuid: prevUuid } as any,
    };
    const next: ClaudeMessage = {
      ...makeUserMsg('next'),
      raw: { uuid: nextUuid } as any,
    };
    const result = preserveMessageIdentity(prev, next);
    // uuid is not stripped because prevUuid exists
    expect(getRawUuid(result)).toBe(nextUuid);
  });
});

// ---------------------------------------------------------------------------
// appendOptimisticMessageIfMissing
// ---------------------------------------------------------------------------

describe('appendOptimisticMessageIfMissing', () => {
  it('returns nextList unchanged when prev list is empty', () => {
    const next = [makeUserMsg('hi')];
    expect(appendOptimisticMessageIfMissing([], next)).toBe(next);
  });

  it('returns nextList unchanged when last prev is not optimistic', () => {
    const prev = [makeUserMsg('prev')];
    const next = [makeUserMsg('next')];
    expect(appendOptimisticMessageIfMissing(prev, next)).toBe(next);
  });

  it('never treats a local steer bubble as the backend copy of a send with the same text', () => {
    const question = makeUserMsg('question', { timestamp: '2026-01-01T00:00:00Z' });
    const bubble = makeUserMsg('continue', { steerId: 'steer-1', steered: true, timestamp: '2026-01-01T00:00:01Z' });
    const sent = makeUserMsg('continue', { isOptimistic: true, timestamp: '2026-01-01T00:00:02Z' });
    const snapshot = [{ ...question }];
    const merged = appendOptimisticMessageIfMissing([question, bubble, sent], snapshot);
    expect(merged).toEqual([snapshot[0], bubble, sent]);
  });

  it('never treats a persisted steer row as the backend copy of a send with the same text', () => {
    const bubble = makeUserMsg('continue', { steerId: 'steer-1', steered: true });
    const sent = makeUserMsg('continue', {
      isOptimistic: true,
      timestamp: new Date().toISOString(),
      raw: { clientMessageId: 'client-1', message: { content: [{ type: 'text', text: 'continue' }] } },
    });
    const persisted = makeUserMsg('continue', {
      raw: { uuid: 'row-steer', steerId: 'steer-1', steered: true, message: { content: [{ type: 'text', text: 'continue' }] } },
    });
    const snapshot = [makeUserMsg('question'), persisted];
    const merged = appendOptimisticMessageIfMissing([makeUserMsg('question'), bubble, sent], snapshot);
    expect(merged).toEqual([...snapshot, sent]);
  });

  it('appends optimistic message when no match in nextList', () => {
    const ts = new Date().toISOString();
    const optimistic = makeUserMsg('hello', { isOptimistic: true, timestamp: ts });
    const prev = [optimistic];
    const next: ClaudeMessage[] = [makeAssistantMsg('different response')];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(2);
    expect(result[result.length - 1]).toBe(optimistic);
  });

  it('does not append when optimistic message is matched by content and time', () => {
    const ts = new Date().toISOString();
    const optimistic = makeUserMsg('hello world', { isOptimistic: true, timestamp: ts });
    const backendMsg = makeUserMsg('hello world', { timestamp: ts });
    const prev = [optimistic];
    const next = [backendMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(backendMsg);
  });

  it('matches the latest backend user message by content even when confirmation is delayed', () => {
    const oldTs = new Date(Date.now() - OPTIMISTIC_MESSAGE_TIME_WINDOW - 1000).toISOString();
    const newTs = new Date().toISOString();
    const optimistic = makeUserMsg('slow confirmation', { isOptimistic: true, timestamp: oldTs });
    const backendMsg = makeUserMsg('slow confirmation', { timestamp: newTs });
    const prev = [optimistic];
    const next = [backendMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(backendMsg);
  });

  it('matches delayed optimistic text against the latest backend user when older history has same content', () => {
    const optimistic = makeUserMsg('repeatable prompt', {
      isOptimistic: true,
      timestamp: new Date(Date.now() - OPTIMISTIC_MESSAGE_TIME_WINDOW - 1000).toISOString(),
    });
    const olderBackend = makeUserMsg('repeatable prompt', { timestamp: '2026-04-26T00:00:00.000Z' });
    const latestBackend = makeUserMsg('repeatable prompt', { timestamp: new Date().toISOString() });

    const result = appendOptimisticMessageIfMissing(
      [olderBackend, optimistic],
      [olderBackend, makeAssistantMsg('old answer'), latestBackend],
    );

    expect(result).toHaveLength(3);
    expect(result[2]).toBe(latestBackend);
  });

  it.each([
    [{ uuid: 'u1' }, { clientMessageId: 'c2', uuid: 'u1' }],
    [{ clientMessageId: 'c1' }, { clientMessageId: 'c1', uuid: 'u2' }],
  ])('keeps a file with its full identity through partial replay %o', (partial, conflict) => {
    const file = { type: 'attachment' as const, fileName: 'notes.md', mediaType: 'text/markdown' };
    const ids = { clientMessageId: 'c1', uuid: 'u1' };
    const original = makeUserMsg('continue', { raw: { ...ids, content: [file] } });
    const weak = makeUserMsg('continue', { raw: { ...partial, content: [] } });
    const replay = appendOptimisticMessageIfMissing([original], [weak]);
    const replacement = makeUserMsg('continue', { raw: { ...conflict, content: [] } });
    expect(appendOptimisticMessageIfMissing(replay, [replacement])).toEqual([replacement]);
    const full = makeUserMsg('continue', { raw: { ...ids, content: [] } });
    const prepended = appendOptimisticMessageIfMissing(replay, [weak, full]);
    expect(prepended[0]).toBe(weak);
    expect(prepended[1]).toMatchObject({ raw: { content: [file] } });
    const pending = { ...original, isOptimistic: true };
    const confirmed = appendOptimisticMessageIfMissing([pending], [full, weak]);
    expect(confirmed[0]).toMatchObject({ raw: { content: [file] } });
    expect(confirmed[1]).toBe(weak);
  });

  it('merges attachment blocks from optimistic message into matched backend message', () => {
    const ts = new Date().toISOString();
    const attachmentBlock = { type: 'attachment', name: 'file.txt', data: 'base64data' };
    const optimistic = makeUserMsg('hello', {
      isOptimistic: true,
      timestamp: ts,
      raw: {
        message: {
          content: [attachmentBlock, { type: 'text', text: 'hello' }],
        },
      } as any,
    });
    const backendMsg = makeUserMsg('hello', { timestamp: ts });
    const prev = [optimistic];
    const next = [backendMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(1);
    const raw = result[0].raw as any;
    expect(Array.isArray(raw?.message?.content)).toBe(true);
    const hasAttachment = raw.message.content.some((b: any) => b.type === 'attachment');
    expect(hasAttachment).toBe(true);
  });

  it('keeps the optimistic user message when a lagging snapshot omits it entirely', () => {
    // Regression for "my message disappears but the agent answers it": a snapshot
    // (e.g. a background session_updated reload) arrives that does NOT yet contain
    // the just-sent user message — every message in it predates the send. The
    // optimistic bubble must be KEPT (not dropped) so the user still sees what
    // they sent; a later snapshot containing the persisted message replaces it.
    const optimisticTime = Date.now();
    const staleTime = optimisticTime - 10000; // 10 seconds older

    const optimistic = makeUserMsg('fresh message', {
      isOptimistic: true,
      timestamp: new Date(optimisticTime).toISOString(),
    });
    const staleAssistant = makeAssistantMsg('old response', {
      timestamp: new Date(staleTime).toISOString(),
    });

    const prev = [staleAssistant, optimistic];
    const next: ClaudeMessage[] = [staleAssistant];

    const result = appendOptimisticMessageIfMissing(prev, next);
    // The snapshot has no user message with this text → keep the optimistic one.
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(staleAssistant);
    expect(result[1]).toBe(optimistic);
  });

  it('matches backend user message when Java sends numeric timestamp (millis)', () => {
    // Java's MessageJsonConverter sends timestamp as number (milliseconds),
    // while frontend optimistic message uses ISO string format.
    // Verify fallback matches correctly even with format difference.
    const nowMs = Date.now();
    const javaTimestamp = nowMs + 500; // Java creates message slightly later

    const optimistic = makeUserMsg('hello', {
      isOptimistic: true,
      timestamp: new Date(nowMs).toISOString(),
    });
    // Simulate Java message with numeric timestamp (as number, not string)
    const backendMsg: ClaudeMessage = {
      type: 'user',
      content: 'hello',
      timestamp: javaTimestamp as unknown as string, // TypeScript type hack to simulate Java format
    };

    const prev = [optimistic];
    const next = [backendMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(1);
    // Should match and use backend message (even with numeric timestamp)
    expect(result[0]).toBe(backendMsg);
  });

  it('matches backend user message when Java timestamp is slightly older than optimistic', () => {
    // In some async scenarios, Java's timestamp may be older than frontend's
    // due to clock skew or processing delays. Verify fallback allows match
    // within time window.
    const nowMs = Date.now();
    const javaTimestamp = nowMs - 3000; // Java message 3 seconds older (within window)

    const optimistic = makeUserMsg('hello', {
      isOptimistic: true,
      timestamp: new Date(nowMs).toISOString(),
    });
    const backendMsg: ClaudeMessage = {
      type: 'user',
      content: 'hello',
      timestamp: javaTimestamp as unknown as string,
    };

    const prev = [optimistic];
    const next = [backendMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(backendMsg);
  });

  it('matches when backend has raw.timestamp (ISO) and optimistic has message.timestamp (ISO)', () => {
    // Simulates compact scenario: SDK messages have raw.timestamp as ISO string
    const nowMs = Date.now();
    const sdkTimestamp = new Date(nowMs).toISOString();

    const optimistic = makeUserMsg('compact test', {
      isOptimistic: true,
      timestamp: new Date(nowMs + 100).toISOString(),
    });
    // Backend message from SDK has raw.timestamp (ISO string)
    const backendMsg: ClaudeMessage = {
      type: 'user',
      content: 'compact test',
      timestamp: '', // message.timestamp may be empty or stale from Java
      raw: { timestamp: sdkTimestamp },
    };

    const prev = [optimistic];
    const next = [backendMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(backendMsg);
  });

  it('matches when both have raw.timestamp in different formats', () => {
    // Backend: raw.timestamp is number (milliseconds)
    // Optimistic: raw.timestamp is ISO string
    const nowMs = Date.now();

    const optimistic: ClaudeMessage = {
      type: 'user',
      content: 'mixed format',
      isOptimistic: true,
      timestamp: new Date(nowMs).toISOString(),
      raw: { timestamp: new Date(nowMs).toISOString() },
    };
    const backendMsg: ClaudeMessage = {
      type: 'user',
      content: 'mixed format',
      timestamp: nowMs - 500 as unknown as string,
      raw: { timestamp: nowMs }, // number format
    };

    const prev = [optimistic];
    const next = [backendMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(backendMsg);
  });

  it('does not append optimistic when a backend copy with the same text exists (timestamp skew)', () => {
    // The snapshot DOES contain the backend copy of the just-sent message, but
    // its timestamp skewed past the match window (clock skew / async delay). It
    // must be recognized by CONTENT and NOT duplicated by appending the optimistic.
    const nowMs = Date.now();
    const oldBackendTimestamp = nowMs - 10000; // 10 seconds older, outside window

    const optimistic = makeUserMsg('new message', {
      isOptimistic: true,
      timestamp: new Date(nowMs).toISOString(),
    });
    const backendMsg: ClaudeMessage = {
      type: 'user',
      content: 'new message',
      timestamp: '',
      raw: { timestamp: new Date(oldBackendTimestamp).toISOString() },
    };
    const newerMsg: ClaudeMessage = {
      type: 'assistant',
      content: 'response',
      timestamp: new Date(nowMs - 1000).toISOString(),
    };
    const prev = [newerMsg, optimistic];
    const next = [newerMsg, backendMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    // Backend copy present by content → no duplicate appended.
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(newerMsg);
    expect(result[1]).toBe(backendMsg);
  });

  it('matches backend user message even when other messages have older timestamps (compact scenario)', () => {
    // Compact scenario: backend sends compact summary (old timestamp) + new user message.
    // The new user message's timestamp should match the optimistic, even if compact summary
    // has an older timestamp that would trigger stale update guard.
    const nowMs = Date.now();
    const sdkTimestamp = new Date(nowMs).toISOString(); // SDK sends ISO format
    const compactSummaryTimestamp = nowMs - 30000; // Compact summary is 30 seconds older

    const optimistic = makeUserMsg('after compact', {
      isOptimistic: true,
      timestamp: new Date(nowMs).toISOString(),
    });
    // Compact summary message (older timestamp)
    const compactSummary: ClaudeMessage = {
      type: 'assistant',
      content: 'compact summary text',
      timestamp: new Date(compactSummaryTimestamp).toISOString(),
    };
    // New user message from SDK (timestamp matches optimistic within window)
    const backendUserMsg: ClaudeMessage = {
      type: 'user',
      content: 'after compact',
      timestamp: '', // message.timestamp may be empty from Java
      raw: { timestamp: sdkTimestamp }, // SDK provides ISO timestamp in raw
    };

    const prev = [optimistic];
    const next = [compactSummary, backendUserMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    // Should match backendUserMsg (not trigger stale update guard based on compactSummary)
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(compactSummary);
    expect(result[1]).toBe(backendUserMsg);
  });

  it('matches backend user message when its timestamp is slightly older than optimistic', () => {
    // Real-world timing: SDK receives message slightly after frontend creates optimistic.
    // SDK timestamp (T2) < frontend optimistic timestamp (T1) by a few milliseconds.
    // Should still match because time difference is within window.
    const nowMs = Date.now();
    const sdkTimestamp = new Date(nowMs - 500).toISOString(); // SDK timestamp 500ms older

    const optimistic = makeUserMsg('timing test', {
      isOptimistic: true,
      timestamp: new Date(nowMs).toISOString(),
    });
    const backendUserMsg: ClaudeMessage = {
      type: 'user',
      content: 'timing test',
      timestamp: '',
      raw: { timestamp: sdkTimestamp },
    };
    const assistantMsg = makeAssistantMsg('previous response', {
      timestamp: new Date(nowMs - 1000).toISOString(),
    });

    const prev = [assistantMsg, optimistic];
    const next = [assistantMsg, backendUserMsg];

    const result = appendOptimisticMessageIfMissing(prev, next);
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(assistantMsg);
    expect(result[1]).toBe(backendUserMsg);
  });
});

// ---------------------------------------------------------------------------
// sliceBackendPrefix — webview-only steer rows must not consume a Java index
// (review round 2, blocker 1)
// ---------------------------------------------------------------------------

describe('sliceBackendPrefix', () => {
  const steerBubble = (steerId: string): ClaudeMessage => makeUserMsg('steered text', {
    isOptimistic: true,
    steered: true,
    steerId,
    steerPending: true,
    raw: { steerId, steered: true } as any,
  });

  it('keeps the next user message that a steer bubble shifted past the index', () => {
    // The webview has [q1, A1, bubble, U2] but Java knows only [q1, A1, U2],
    // so its tail [A2]@3 must splice after q1/A1/U2. Counting the bubble made
    // the slice stop one row early and dropped "second question" entirely.
    const q1 = makeUserMsg('q1');
    const a1 = makeAssistantMsg('answer 1');
    const bubble = steerBubble('steer-1');
    const u2 = makeUserMsg('second question');

    const prefix = sliceBackendPrefix([q1, a1, bubble, u2], 0, 3);

    expect(prefix).toEqual([q1, a1, bubble, u2]);
    expect(prefix?.map(m => m.content)).toContain('second question');
  });

  it('counts only backend rows, never webview-only steer bubbles', () => {
    const q1 = makeUserMsg('q1');
    const bubbleA = steerBubble('steer-1');
    const bubbleB = steerBubble('steer-2');
    const a1 = makeAssistantMsg('answer');

    // backendIndex 2 = q1 + a1; both bubbles ride along without consuming one.
    expect(sliceBackendPrefix([q1, bubbleA, bubbleB, a1], 0, 2))
      .toEqual([q1, bubbleA, bubbleB, a1]);
    // backendIndex 1 = q1 only; the bubbles after it still ride along.
    expect(sliceBackendPrefix([q1, bubbleA, bubbleB, a1], 0, 1))
      .toEqual([q1, bubbleA, bubbleB]);
  });

  it('keeps prepended history out of the backend index', () => {
    const page = makeUserMsg('paged history');
    const q1 = makeUserMsg('q1');
    const bubble = steerBubble('steer-1');

    // backendIndex 1 counts only q1; the bubble rides along uncounted.
    const prefix = sliceBackendPrefix([page, q1, bubble], 1, 1);

    expect(prefix).toEqual([page, q1, bubble]);
  });

  it('rejects a missing prefix even when the bubble fills the apparent gap', () => {
    expect(sliceBackendPrefix([makeUserMsg('q'), steerBubble('s')], 0, 2)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// sliceBackendWindow — unchanged suffix kept by range updates
// ---------------------------------------------------------------------------

describe('sliceBackendWindow', () => {
  const steerBubble = (steerId: string): ClaudeMessage => makeUserMsg('steered text', {
    isOptimistic: true,
    steered: true,
    steerId,
    steerPending: true,
    raw: { steerId, steered: true } as any,
  });

  it('collects only the backend rows in the requested window', () => {
    const rows = ['a', 'b', 'c', 'd', 'e'].map((text, index) =>
      index % 2 === 0 ? makeUserMsg(text) : makeAssistantMsg(text));

    expect(sliceBackendWindow(rows, 0, 0, 1, 3)).toEqual(rows.slice(1, 4));
  });

  it('counts only backend rows and keeps adjacent steer bubbles with their row', () => {
    const a = makeUserMsg('a');
    const bubble = steerBubble('steer-1');
    const b = makeAssistantMsg('b');
    const c = makeUserMsg('c');

    expect(sliceBackendWindow([a, bubble, b, c], 0, 0, 1, 1)).toEqual([b]);
    expect(sliceBackendWindow([a, b, bubble, c], 0, 0, 2, 1)).toEqual([c]);
    expect(sliceBackendWindow([a, b, c, bubble], 0, 0, 1, 2)).toEqual([b, c, bubble]);
  });

  it('skips prepended history and rejects a window the page does not carry', () => {
    const page = makeUserMsg('paged');
    const a = makeUserMsg('a');
    const b = makeAssistantMsg('b');

    expect(sliceBackendWindow([page, a, b], 1, 0, 0, 2)).toEqual([a, b]);
    expect(sliceBackendWindow([page, a, b], 1, 0, 1, 2)).toBeUndefined();
    expect(sliceBackendWindow([a, b], 0, 0, 0, 0)).toEqual([]);
  });

  it('translates indexes relative to a recreated tail window', () => {
    // A recreated tail holds backend rows 220-222; a range keeping 222 must
    // find it at local index 2 instead of looking for absolute index 222.
    const rows = ['220', '221', '222'].map((text, index) =>
      index === 1 ? makeAssistantMsg(text) : makeUserMsg(text));

    expect(sliceBackendWindow(rows, 0, 220, 222, 1)).toEqual([rows[2]]);
    expect(sliceBackendWindow(rows, 0, 220, 221, 2)).toEqual([rows[1], rows[2]]);
    // A range that starts before the window is not on the page.
    expect(sliceBackendWindow(rows, 0, 220, 219, 1)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// appendOptimisticMessageIfMissing — pending steer bubbles (R1-5)
// ---------------------------------------------------------------------------

describe('appendOptimisticMessageIfMissing steer bubbles', () => {
  const steerTime = '2026-04-26T10:00:01.000Z';
  const makeSteerBubble = (content: string, steerId: string, timestamp = steerTime): ClaudeMessage =>
    makeUserMsg(content, {
      isOptimistic: true,
      steered: true,
      steerId,
      steerPending: true,
      timestamp,
      raw: { steerId, steered: true } as any,
    });

  it('keeps a pending steer whose text repeats an earlier user message', () => {
    const earlier = makeUserMsg('continue', { timestamp: '2026-04-26T00:00:00.000Z' });
    const steer = makeSteerBubble('continue', 'steer-1');
    // The snapshot has the earlier copy of the same text but no steer row yet.
    const next = [earlier, makeAssistantMsg('working on it', { timestamp: '2026-04-26T10:00:00.000Z' })];

    const result = appendOptimisticMessageIfMissing([earlier, steer], next);

    expect(result).toHaveLength(3);
    expect(result[2]).toBe(steer);
  });

  it('keeps two back-to-back pending steers that are not the tail', () => {
    const first = makeSteerBubble('yes', 'steer-1');
    const second = makeSteerBubble('yes', 'steer-2', '2026-04-26T10:00:02.000Z');
    const tail = makeUserMsg('a normal message', { timestamp: '2026-04-26T10:00:03.000Z' });
    // The tail is a non-optimistic row, so the old early return would have
    // dropped both steers before this change.
    const next = [makeAssistantMsg('answer', { timestamp: '2026-04-26T10:00:00.000Z' })];

    const result = appendOptimisticMessageIfMissing([first, second, tail], next);

    expect(result).toHaveLength(3);
    expect(result[1]).toBe(first);
    expect(result[2]).toBe(second);
  });

  it('does not duplicate a steer the snapshot already carries by id', () => {
    const steer = makeSteerBubble('continue', 'steer-1');
    const backendCopy = makeUserMsg('continue', {
      timestamp: steer.timestamp,
      raw: { steerId: 'steer-1' } as any,
    });

    const result = appendOptimisticMessageIfMissing([steer], [backendCopy]);

    expect(result).toHaveLength(1);
    expect(result[0]).toBe(backendCopy);
  });

  it.each([
    { answerTime: steerTime, steerIndex: 1 },
    { answerTime: '2026-04-26T10:00:01.001Z', steerIndex: 0 },
  ])('keeps a folded steer in order before persistence (answer at $answerTime)', ({ answerTime, steerIndex }) => {
    // The daemon drops the queued_command attachment and Java inserts no live
    // row, so after the fold the transcript copy is the only one until history
    // is rewritten. A snapshot without it must not blank the bubble.
    const settled = makeUserMsg('continue', {
      steered: true,
      steerId: 'steer-1',
      steerPending: false,
      timestamp: steerTime,
    });

    const answer = makeAssistantMsg('answer', { timestamp: answerTime });
    const result = appendOptimisticMessageIfMissing([settled], [answer]);

    expect(result).toHaveLength(2);
    expect(result[steerIndex]).toBe(settled);
    expect(result[1 - steerIndex]).toBe(answer);
  });

  it('carries the badge onto the persisted copy when a snapshot supersedes a folded bubble', () => {
    const settled = makeUserMsg('continue', {
      steered: true,
      steerId: 'steer-1',
      steerPending: false,
      timestamp: new Date().toISOString(),
    });
    // The rewritten history row is a plain user row with the same text. The
    // bubble is superseded, but its attempt identity must survive on the row
    // that replaces it: a reload whose replay lost the ledger stamp (write +
    // RPC timeout) would otherwise silently erase the badge (附加 2).
    const persisted = makeUserMsg('continue', { timestamp: new Date().toISOString() });

    const result = appendOptimisticMessageIfMissing([settled], [persisted]);

    expect(result).toHaveLength(1);
    expect(result[0]).not.toBe(persisted);
    expect(result[0]).toMatchObject({
      content: 'continue', steered: true, steerPending: false,
      raw: { steerId: 'steer-1', steered: true },
    });
  });

  it('keeps a folded steer whose text repeats an earlier message until its own copy lands', () => {
    // The earlier "continue" must not be mistaken for the folded steer's copy.
    const earlier = makeUserMsg('continue', { timestamp: '2026-04-26T00:00:00.000Z' });
    const settled = makeUserMsg('continue', {
      steered: true,
      steerId: 'steer-1',
      steerPending: false,
      timestamp: steerTime,
    });

    // Snapshot still has only the earlier copy (count 1, unchanged).
    const result = appendOptimisticMessageIfMissing([earlier, settled], [earlier]);
    expect(result).toHaveLength(2);
    expect(result[1]).toBe(settled);

    // Once a second copy arrives, the folded bubble is superseded.
    const persisted = makeUserMsg('continue', { timestamp: new Date().toISOString() });
    const superseded = appendOptimisticMessageIfMissing([earlier, settled], [earlier, persisted]);
    expect(superseded).toHaveLength(2);
    expect(superseded[1]).toBe(persisted);
  });

  it('R3: keeps two pending steers with identical text and distinct steerIds across a refresh', () => {
    // The author reproduced this with two pending "continue" messages one
    // second apart: different steerIds, but only the first bubble survived a
    // snapshot refresh. The second bubble (the optimistic tail) was matched to
    // the first by text+time and collapsed. Pending steers must be matched by
    // steerId only.
    const firstTs = '2026-04-26T10:00:01.000Z';
    const secondTs = '2026-04-26T10:00:02.000Z';
    const first = makeUserMsg('continue', {
      isOptimistic: true, steered: true, steerId: 'steer-1', steerPending: true,
      timestamp: firstTs, raw: { steerId: 'steer-1', steered: true } as any,
    });
    const second = makeUserMsg('continue', {
      isOptimistic: true, steered: true, steerId: 'steer-2', steerPending: true,
      timestamp: secondTs, raw: { steerId: 'steer-2', steered: true } as any,
    });
    // Snapshot knows neither pending steer yet.
    const next = [makeAssistantMsg('working on it')];

    const result = appendOptimisticMessageIfMissing([first, second], next);

    expect(result.filter(m => m.content === 'continue')).toHaveLength(2);
    expect(result.some(m => (m as any).steerId === 'steer-1')).toBe(true);
    expect(result.some(m => (m as any).steerId === 'steer-2')).toBe(true);
    // The second bubble stays where it happened, not folded into the first.
    const idx1 = result.findIndex(m => (m as any).steerId === 'steer-1');
    const idx2 = result.findIndex(m => (m as any).steerId === 'steer-2');
    expect(idx2).toBeGreaterThan(idx1);
  });

  it('R3: a pending steer tail is kept when the snapshot row has no matching steerId', () => {
    const ts = new Date().toISOString();
    const steer = makeSteerBubble('continue', 'steer-1', ts);
    // A backend row with the same text/time but NO steerId is not this steer's
    // copy — it may be another "continue" steer (review item R3). Keep the
    // pending bubble so it cannot be swallowed by a text-only match.
    const unrelated = makeUserMsg('continue', { timestamp: ts });

    const result = appendOptimisticMessageIfMissing([steer], [unrelated]);

    expect(result).toHaveLength(2);
    expect(result.some(m => (m as any).steerId === 'steer-1')).toBe(true);

    // When the snapshot DOES carry the id, the bubble is deduplicated.
    const withId = makeUserMsg('continue', {
      timestamp: ts, raw: { steerId: 'steer-1' } as any,
    });
    const deduped = appendOptimisticMessageIfMissing([steer], [withId]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]).toBe(withId);
  });
});

// ---------------------------------------------------------------------------
// appendOptimisticMessageIfMissing - steer bubble ordering
//
// A steer bubble is a frontend-only row the backend never carries while the
// turn is live, so every snapshot re-attaches it. Appending it to the end of
// the list sank it below every row the backend added since - which is what
// made the "Inserted into this turn" rows pile up at the bottom of the
// transcript while later normal messages floated above them.
// ---------------------------------------------------------------------------

describe('appendOptimisticMessageIfMissing steer bubble ordering', () => {
  const makeSteerBubble = (content: string, steerId: string, timestamp: string): ClaudeMessage =>
    makeUserMsg(content, {
      isOptimistic: true,
      steered: true,
      steerId,
      steerPending: true,
      timestamp,
      raw: { steerId, steered: true } as any,
    });

  const makeSettledSteer = (content: string, steerId: string, timestamp: string): ClaudeMessage =>
    makeUserMsg(content, {
      steered: true,
      steerId,
      steerPending: false,
      timestamp,
      raw: { steerId, steered: true } as any,
    });

  it('keeps a steer bubble above a normal message sent after it', () => {
    // The user steered at 10:00:01, the CLI answered, then the user sent a
    // new message at 10:00:03. The steer must stay above that later message.
    const question = makeUserMsg('do it', { timestamp: '2026-04-26T10:00:00.000Z' });
    const steer = makeSteerBubble('also check the logs', 'steer-1', '2026-04-26T10:00:01.000Z');
    const answer = makeAssistantMsg('on it', { timestamp: '2026-04-26T10:00:02.000Z' });
    const later = makeUserMsg('and now the summary', { timestamp: '2026-04-26T10:00:03.000Z' });

    // The backend snapshot knows about the later message but not the steer.
    const next = [question, answer, later];

    const result = appendOptimisticMessageIfMissing([question, steer, answer, later], next);

    expect(result).toHaveLength(4);
    expect(result[1]).toBe(steer);
    expect(result[2]).toBe(answer);
    expect(result[3]).toBe(later);
  });

  it('keeps several steer bubbles in the order they were dispatched', () => {
    const question = makeUserMsg('do it', { timestamp: '2026-04-26T10:00:00.000Z' });
    const first = makeSteerBubble('first remark', 'steer-1', '2026-04-26T10:00:01.000Z');
    const second = makeSteerBubble('second remark', 'steer-2', '2026-04-26T10:00:02.000Z');
    const answer = makeAssistantMsg('on it', { timestamp: '2026-04-26T10:00:03.000Z' });
    const later = makeUserMsg('next question', { timestamp: '2026-04-26T10:00:04.000Z' });

    const next = [question, answer, later];

    const result = appendOptimisticMessageIfMissing([question, first, second, answer, later], next);

    expect(result).toHaveLength(5);
    expect(result[1]).toBe(first);
    expect(result[2]).toBe(second);
    expect(result[3]).toBe(answer);
    expect(result[4]).toBe(later);
  });

  it('keeps a folded steer bubble above a later normal message after a reload', () => {
    // History reload: the backend persisted the steer as a plain user row, so
    // the bubble is superseded. The surviving row must still not sink below
    // the message the user sent afterwards.
    const question = makeUserMsg('do it', { timestamp: '2026-04-26T10:00:00.000Z' });
    const steer = makeSettledSteer('also check the logs', 'steer-1', '2026-04-26T10:00:01.000Z');
    const answer = makeAssistantMsg('on it', { timestamp: '2026-04-26T10:00:02.000Z' });
    const later = makeUserMsg('and now the summary', { timestamp: '2026-04-26T10:00:03.000Z' });

    // The snapshot carries the persisted copy of the steer.
    const persisted = makeUserMsg('also check the logs', { timestamp: '2026-04-26T10:00:01.000Z' });
    const next = [question, persisted, answer, later];

    const result = appendOptimisticMessageIfMissing([question, steer, answer, later], next);

    expect(result).toHaveLength(4);
    // The plain snapshot copy supersedes the bubble in place, and the bubble's
    // attempt identity is carried onto it (review 附加 2): the reload path lost
    // the badge whenever the ledger had no entry for the attempt (write + RPC
    // timeout), silently erasing a badge the user already saw.
    expect(result[1]).toMatchObject({
      content: 'also check the logs', steered: true, raw: { steered: true, steerId: 'steer-1' },
    });
    expect(result[2]).toBe(answer);
    expect(result[3]).toBe(later);
  });

  it('carries the badge onto the matching reload row for an unconfirmed backstop bubble', () => {
    // Same guarantee for a bubble the TTL / turn-end backstop settled as
    // unconfirmed: after a reload whose replay row is plain, the transcript
    // must still show the neutral badge for this attempt, never a silently
    // stripped plain message.
    const question = makeUserMsg('do it', { timestamp: '2026-04-26T10:00:00.000Z' });
    const bubble = makeUserMsg('fix the tests', {
      timestamp: '2026-04-26T10:00:01.000Z',
      steered: true, steerId: 'steer-ttl', steerPending: false, steerUnconfirmed: true,
      raw: { steerId: 'steer-ttl', steered: true } as any,
    });
    const answer = makeAssistantMsg('on it', { timestamp: '2026-04-26T10:00:02.000Z' });
    const persisted = makeUserMsg('fix the tests', { timestamp: '2026-04-26T10:00:01.500Z' });
    const next = [question, answer, persisted];

    const result = appendOptimisticMessageIfMissing([question, bubble, answer], next);

    // Exactly one row carries this attempt id after the refresh.
    const badged = result.filter(row => row.raw && typeof row.raw === 'object' && (row.raw as any).steerId === 'steer-ttl');
    expect(badged).toHaveLength(1);
    expect(badged[0]).toMatchObject({ content: 'fix the tests', steered: true });
  });

  it.each([{ clientMessageId: 'ordinary-Y' }, { codexTurnId: 'another-turn' }, { codexThreadId: 'other' }])(
    'keeps a same-text prompt with conflicting identity %o ordinary', identity => {
      const bubble = makeUserMsg('continue', { steered: true, steerId: 'steer-X', steerUnconfirmed: true,
        raw: { steerId: 'steer-X', codexThreadId: 'thread', codexTurnId: 'turn' } });
      const ordinary = makeUserMsg('continue', { raw: identity });
      expect(appendOptimisticMessageIfMissing([bubble], [ordinary])).toEqual([ordinary]);
    });

  it('does not guess an identity when two plain reload rows share the steered text', () => {
    // Ambiguous match: the steer text also repeats an older prompt. Stamping
    // either copy could credit the wrong row, so the plain copies stay plain.
    const question = makeUserMsg('do it', { timestamp: '2026-04-26T10:00:00.000Z' });
    const earlier = makeUserMsg('also check the logs', { timestamp: '2026-04-26T09:00:00.000Z' });
    const steer = makeSettledSteer('also check the logs', 'steer-1', '2026-04-26T10:00:01.000Z');
    const answer = makeAssistantMsg('on it', { timestamp: '2026-04-26T10:00:02.000Z' });
    const persisted = makeUserMsg('also check the logs', { timestamp: '2026-04-26T10:00:01.000Z' });
    const next = [earlier, question, answer, persisted];

    const result = appendOptimisticMessageIfMissing([earlier, question, steer, answer], next);

    expect(result).toBe(next);
  });

  it('replaces a stamped bubble by id without re-stamping the snapshot', () => {
    // The normal ledger path: the snapshot already carries the attempt id, so
    // the bubble drops and no copy work happens.
    const question = makeUserMsg('do it', { timestamp: '2026-04-26T10:00:00.000Z' });
    const steer = makeSettledSteer('also check the logs', 'steer-1', '2026-04-26T10:00:01.000Z');
    const answer = makeAssistantMsg('on it', { timestamp: '2026-04-26T10:00:02.000Z' });
    const persisted = makeUserMsg('also check the logs', {
      timestamp: '2026-04-26T10:00:01.000Z', raw: { uuid: 'row-1', steered: true, steerId: 'steer-1' } as any,
    });
    const next = [question, persisted, answer];

    const result = appendOptimisticMessageIfMissing([question, steer, answer], next);

    expect(result).toBe(next);
  });

  it('falls back to the end of the list when no row carries a timestamp', () => {
    // Rows without a usable timestamp carry no ordering opinion, so the bubble
    // falls back to the end of the list rather than to an arbitrary position.
    const question = makeUserMsg('do it');
    const steer = makeSteerBubble('also check the logs', 'steer-1', '2026-04-26T10:00:01.000Z');
    const answer = makeAssistantMsg('on it');
    const untimed = [question, answer].map((row) => ({ ...row, timestamp: undefined }));

    const result = appendOptimisticMessageIfMissing([...untimed, steer], untimed);

    expect(result).toHaveLength(3);
    expect(result[2]).toBe(steer);
  });

  it('keeps a mid-turn steer below a streaming assistant whose raw.timestamp advanced', () => {
    // A live assistant row starts before the steer and is updated in place for
    // the whole turn, while Java keeps the SDK's per-frame raw.timestamp (the
    // newest content block's finish time). That value is newer than the steer
    // dispatch, but the bubble still belongs after the row it splits.
    const question = makeUserMsg('do it', { timestamp: '2026-04-26T10:00:00.000Z' });
    const steer = makeSteerBubble('also check the logs', 'steer-1', '2026-04-26T10:00:01.000Z');
    const answer = makeAssistantMsg('on it', {
      timestamp: '2026-04-26T10:00:00.500Z',
      raw: {
        type: 'assistant',
        timestamp: '2026-04-26T10:00:02.000Z',
        message: { content: [] },
      } as any,
    });

    const result = appendOptimisticMessageIfMissing([question, answer, steer], [question, answer]);

    expect(result.map(m => m.content)).toEqual(['do it', 'on it', 'also check the logs']);
  });

  it('keeps a steer below earlier replies recreated by a history reload', () => {
    const old = makeAssistantMsg('old reply', {
      timestamp: '2026-04-26T10:00:03Z',
      raw: { timestamp: '2026-04-26T10:00:00Z' },
    });
    const question = makeUserMsg('new question', { timestamp: '2026-04-26T10:00:01Z' });
    const steer = makeSteerBubble('use B', 'steer-1', '2026-04-26T10:00:02Z');
    const answer = makeAssistantMsg('answer', { timestamp: '2026-04-26T10:00:04Z' });
    expect(appendOptimisticMessageIfMissing([old, question, steer], [old, question, answer]))
      .toEqual([old, question, steer, answer]);
  });

  it('keeps the visible prefix before a steer when the first Java row arrives later', () => {
    const question = makeUserMsg('new question', { timestamp: '2026-04-26T10:00:00Z' });
    const partial = makeAssistantMsg('before', { timestamp: '2026-04-26T10:00:01Z' });
    const steer = {
      ...makeSettledSteer('use B', 's', '2026-04-26T10:00:02Z'),
      steerBoundary: { text: 'before', blockCount: 1 },
    };
    const combined = makeAssistantMsg('beforeafter', { timestamp: '2026-04-26T10:00:03Z' });
    const actual = appendOptimisticMessageIfMissing([question, partial, steer], [question, combined]);
    expect(actual).toEqual([question, combined, steer]);
  });

  it('reads the visible prefix from raw blocks when the assistant has no content string', () => {
    const question = makeUserMsg('new question', { timestamp: '2026-04-26T10:00:00Z' });
    const partial = makeAssistantMsg('before', { timestamp: '2026-04-26T10:00:01Z' });
    const steer = {
      ...makeSettledSteer('use B', 's', '2026-04-26T10:00:02Z'),
      steerBoundary: { text: 'before', blockCount: 1 },
    };
    const combined = makeAssistantMsg('', {
      timestamp: '2026-04-26T10:00:03Z',
      raw: { type: 'assistant', message: { content: [{ type: 'text', text: 'beforeafter' }] } } as any,
    });
    const actual = appendOptimisticMessageIfMissing([question, partial, steer], [question, combined]);
    expect(actual).toEqual([question, combined, steer]);
  });

  it('reads the visible prefix from raw JSON strings when the content string is empty', () => {
    const question = makeUserMsg('new question', { timestamp: '2026-04-26T10:00:00Z' });
    const partial = makeAssistantMsg('before', { timestamp: '2026-04-26T10:00:01Z' });
    const steer = {
      ...makeSettledSteer('use B', 's', '2026-04-26T10:00:02Z'),
      steerBoundary: { text: 'before', blockCount: 1 },
    };
    const combined = makeAssistantMsg('', {
      timestamp: '2026-04-26T10:00:03Z',
      raw: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'beforeafter' }] } }),
    });
    const actual = appendOptimisticMessageIfMissing([question, partial, steer], [question, combined]);
    expect(actual).toEqual([question, combined, steer]);
  });

  it('does not pass a later reply that repeats the steered prefix', () => {
    const question = makeUserMsg('new question', { timestamp: '2026-04-26T10:00:00Z' });
    const partial = makeAssistantMsg('before', { timestamp: '2026-04-26T10:00:01Z' });
    const steer = {
      ...makeSettledSteer('use B', 's', '2026-04-26T10:00:02Z'),
      steerBoundary: { text: 'before', blockCount: 1 },
    };
    const combined = makeAssistantMsg('beforeafter', { timestamp: '2026-04-26T10:00:03Z' });
    const repeated = makeAssistantMsg('beforeafter', { timestamp: '2026-04-26T10:00:04Z' });
    const actual = appendOptimisticMessageIfMissing(
      [question, partial, steer],
      [question, combined, repeated],
    );
    expect(actual).toEqual([question, combined, steer, repeated]);
  });

  it('keeps an earlier local cut before a later persisted steer row', () => {
    const question = makeUserMsg('new question', { timestamp: '2026-04-26T10:00:00Z' });
    const answer = makeAssistantMsg('beforebetween', { timestamp: '2026-04-26T10:00:00Z' });
    const first = makeSettledSteer('use B', 'first', '2026-04-26T10:00:02Z');
    const second = makeSettledSteer('use C', 'second', '2026-04-26T10:00:03Z');
    const persistedSecond = makeUserMsg('use C', {
      timestamp: '2026-04-26T10:00:00Z',
      raw: { steered: true, steerId: 'second' } as any,
    });
    const after = makeAssistantMsg('after', { timestamp: '2026-04-26T10:00:00Z' });
    const actual = appendOptimisticMessageIfMissing(
      [question, answer, first, second],
      [question, answer, persistedSecond, after],
    );
    expect(actual.map(m => m.content)).toEqual(['new question', 'beforebetween', 'use B', 'use C', 'after']);
  });

  it('keeps a pending steer tail above a row the backend added after it', () => {
    // The steer bubble is the optimistic tail: the normal merge path owns it.
    // It must still land above the later row instead of sinking to the bottom.
    const steer = makeSteerBubble('also check the logs', 'steer-1', '2026-04-26T10:00:01.000Z');
    const answer = makeAssistantMsg('on it', { timestamp: '2026-04-26T10:00:02.000Z' });
    const later = makeUserMsg('and now the summary', { timestamp: '2026-04-26T10:00:03.000Z' });

    const result = appendOptimisticMessageIfMissing([steer], [answer, later]);

    expect(result).toHaveLength(3);
    expect(result[0]).toBe(steer);
    expect(result[1]).toBe(answer);
    expect(result[2]).toBe(later);
  });
});

// ---------------------------------------------------------------------------
// preserveLastAssistantIdentity
// ---------------------------------------------------------------------------

describe('preserveLastAssistantIdentity', () => {
  it('keeps a new reply identity when the prompt and its answer arrive together', () => {
    const prev = [makeAssistantMsg('old reply', { timestamp: '2026-04-26T10:00:00Z' })];
    const next = [...prev, makeUserMsg('next question'), makeAssistantMsg('new reply', {
      timestamp: '2026-04-26T10:00:02Z', raw: { uuid: 'new' },
    })];
    expect(preserveLastAssistantIdentity(prev, next, findLastAssistantIndex)).toBe(next);
  });

  it('returns nextList unchanged when prevList has no assistant', () => {
    const prev = [makeUserMsg('hello')];
    const next = [makeAssistantMsg('response')];
    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    expect(result).toBe(next);
  });

  it('returns nextList unchanged when nextList has no assistant', () => {
    const prev = [makeAssistantMsg('prev response')];
    const next = [makeUserMsg('follow-up')];
    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    expect(result).toBe(next);
  });

  it('stabilizes the identity of the last assistant message', () => {
    const prevTs = '2024-01-01T10:00:00.000Z';
    const prev = [makeAssistantMsg('first', { timestamp: prevTs })];
    const next = [makeAssistantMsg('updated', { timestamp: '2024-01-01T10:00:01.000Z' })];

    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    expect(result[0].timestamp).toBe(prevTs);
    expect(result[0].content).toBe('updated');
  });

  it('returns the same nextList reference when no identity change is needed', () => {
    const ts = '2024-01-01T10:00:00.000Z';
    const prev = [makeAssistantMsg('response', { timestamp: ts })];
    const next = [makeAssistantMsg('response', { timestamp: ts })];

    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    // Since timestamps match, preserveMessageIdentity returns next unchanged
    expect(result[0].timestamp).toBe(ts);
  });
});

// ---------------------------------------------------------------------------
// preserveStreamingAssistantContent
// ---------------------------------------------------------------------------

describe('preserveStreamingAssistantContent', () => {
  it('returns nextList unchanged when not streaming', () => {
    const prev = [makeAssistantMsg('streamed long content here')];
    const next = [makeAssistantMsg('short')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(false), ref('streamed long content here'),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result).toBe(next);
  });

  it('returns nextList unchanged when prevList has no assistant', () => {
    const prev = [makeUserMsg('hello')];
    const next = [makeAssistantMsg('response')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(''),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result).toBe(next);
  });

  it('returns nextList unchanged when nextList has no assistant', () => {
    const prev = [makeAssistantMsg('streamed content')];
    const next = [makeUserMsg('user reply')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(''),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result).toBe(next);
  });

  it('returns nextList unchanged when preferred content is not longer than next content', () => {
    const prev = [makeAssistantMsg('short')];
    const next = [makeAssistantMsg('longer backend content')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref('short'),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result).toBe(next);
  });

  it('replaces next assistant content with streamed content when longer', () => {
    const longStreamed = 'a'.repeat(100);
    const prev = [makeAssistantMsg(longStreamed)];
    const next = [makeAssistantMsg('short stale')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(longStreamed),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result).not.toBe(next);
    expect(result[0].content).toBe(longStreamed);
    expect(result[0].isStreaming).toBe(true);
  });

  it('prefers buffer content over prev content when buffer is longer', () => {
    const prevContent = 'prev content';
    const bufferedContent = prevContent + ' with more streamed text';
    const prev = [makeAssistantMsg(prevContent)];
    const next = [makeAssistantMsg('stale short')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(bufferedContent),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result[0].content).toBe(bufferedContent);
  });

  it('uses prev content when buffer is empty or shorter', () => {
    const prevContent = 'longer prev content from a previous render';
    const prev = [makeAssistantMsg(prevContent)];
    const next = [makeAssistantMsg('short stale')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(''),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result[0].content).toBe(prevContent);
  });

  it('handles multi-message list and only patches the last assistant', () => {
    const longContent = 'long streaming content that should be preserved';
    const prev = [makeUserMsg('q'), makeAssistantMsg(longContent)];
    const next = [makeUserMsg('q'), makeAssistantMsg('stale snapshot')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(longContent),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result[0]).toBe(next[0]); // user message unchanged
    expect(result[1].content).toBe(longContent);
  });

  it('does not merge content across different turn IDs', () => {
    const longContent = 'long content from turn 1';
    const prev = [makeAssistantMsg(longContent, { __turnId: 1 })];
    const next = [makeAssistantMsg('short', { __turnId: 2 })];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(longContent),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result).toBe(next);
  });

  it('allows merge when both have same turn ID', () => {
    const longContent = 'long streamed content';
    const prev = [makeAssistantMsg(longContent, { __turnId: 1 })];
    const next = [makeAssistantMsg('short', { __turnId: 1 })];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(longContent),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result[0].content).toBe(longContent);
  });

  it('allows merge when neither has turn ID (backward compat)', () => {
    const longContent = 'long content without turn ID';
    const prev = [makeAssistantMsg(longContent)];
    const next = [makeAssistantMsg('short')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(longContent),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result[0].content).toBe(longContent);
  });

  it('blocks merge when only prev has turn ID (streaming vs history)', () => {
    const longContent = 'long streaming content';
    const prev = [makeAssistantMsg(longContent, { __turnId: 1 })];
    const next = [makeAssistantMsg('history snapshot')];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref(longContent),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result).toBe(next);
    expect(result[0].content).toBe('history snapshot');
  });

  it('blocks merge when only next has turn ID (history vs streaming)', () => {
    const prev = [makeAssistantMsg('old history content')];
    const next = [makeAssistantMsg('new streaming', { __turnId: 2 })];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref('buffer'),
      findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(result).toBe(next);
    expect(result[0].content).toBe('new streaming');
  });
});

describe('hasOverlappingUserIdentity', () => {
  const first = makeUserMsg('first', { raw: { clientMessageId: 'cm-1', uuid: 'uuid-1' } });
  const otherUuid = makeUserMsg('second', { raw: { clientMessageId: 'cm-1', uuid: 'uuid-2' } });
  const otherClient = makeUserMsg('third', { raw: { clientMessageId: 'cm-2', uuid: 'uuid-1' } });

  it('requires both known IDs and still finds partial rows beside conflicting pairs', () => {
    const conflicts = [otherUuid, otherClient];
    expect(hasOverlappingUserIdentity([first], conflicts)).toBe(false);
    expect(hasOverlappingUserIdentity([first], [first, ...conflicts])).toBe(true);
    for (const raw of [{ clientMessageId: 'cm-1' }, { uuid: 'uuid-1' }]) {
      const partial = makeUserMsg('original', { raw: JSON.stringify(raw) });
      expect(hasOverlappingUserIdentity([first], [partial, ...conflicts])).toBe(true);
      expect(hasOverlappingUserIdentity([partial], [first])).toBe(true);
    }
  });
});

describe('preserveLatestMessagesOnShrink', () => {
  it.each(['uuid', 'clientMessageId', 'text'])('keeps repeated prompts distinct across a compacted replay by %s', key => {
    const prompt = (id: string) => makeUserMsg('continue', key === 'text' ? {} : { raw: { [key]: id } });
    const first = prompt('first');
    const second = prompt('second');
    const closed = makeAssistantMsg('before', { __turnId: 2, __compactClosed: true });
    const boundary = makeMsg('system', '', { raw: { subtype: 'compact_boundary' } });
    const live = makeAssistantMsg('after', { __turnId: 2, isStreaming: true });
    const local = [first, makeAssistantMsg('old'), second, closed, boundary, live];
    const correction = [prompt('first'), makeAssistantMsg('old', { raw: { uuid: 'persisted' } })];
    expect(reconcileCompactionRows(local, correction, 2).rows).toEqual([...correction, ...local.slice(2)]);
    expect(reconcileCompactionRows(local, [first], 2).rows).toEqual(local);
  });

  it('does not graft an old compacted answer onto an unrelated prompt with the same text', () => {
    const first = makeUserMsg('continue', { raw: { uuid: 'old' } });
    const boundary = makeMsg('system', '', { raw: { subtype: 'compact_boundary' } });
    const local = [first, makeAssistantMsg('before'), boundary, makeAssistantMsg('after', { __turnId: 2 })];
    const other = [makeUserMsg('continue', { raw: { uuid: 'other' } }), makeAssistantMsg('new')];
    expect(reconcileCompactionRows(local, other, 2).rows).toEqual(other);
    expect(preserveLatestMessagesOnShrink(local, other, 'claude')).toEqual(other);
  });

  it('never copies a previous turn after an unnumbered compaction marker in a new prompt', () => {
    const boundary = makeMsg('system', '', { raw: { subtype: 'compact_boundary' } });
    const previous = [makeUserMsg('Old'), boundary, makeAssistantMsg('Old answer', { __turnId: 1 })];
    const incoming = [...previous, makeUserMsg('Next'), boundary];
    expect(reconcileCompactionRows(previous, incoming, 2).rows).toEqual(incoming);
  });

  it('does not attach a continuation to a different closed record with the same text', () => {
    const question = makeUserMsg('Check');
    const saved = makeAssistantMsg('same', { raw: { uuid: 'original' }, __turnId: 2, __compactClosed: true });
    const prev = [question, saved, makeAssistantMsg('after', { __turnId: 2 })];
    const other = makeAssistantMsg('same', { raw: { uuid: 'other' } });
    const incoming = [question, other, makeMsg('system', '', { raw: { subtype: 'compact_boundary' } })];
    expect(preserveLatestMessagesOnShrink(prev, incoming, 'claude')).toEqual(incoming);
    expect(reconcileCompactionRows(prev, incoming, 2).rows).toMatchObject(incoming);
  });

  it('rejects conflicting boundary UUIDs even when both summaries lack UUIDs', () => {
    const question = makeUserMsg('Check');
    const before = makeAssistantMsg('before');
    const summary = makeUserMsg('summary', { raw: { isCompactSummary: true } });
    const after = makeAssistantMsg('after', { __turnId: 2, __compactClosed: true });
    const cut1 = makeMsg('system', '', { raw: { subtype: 'compact_boundary', uuid: 'cut-1' } });
    const cut2 = makeMsg('system', '', { raw: { subtype: 'compact_boundary', uuid: 'cut-2' } });
    const prev = [question, before, cut1, summary, after];
    const incoming = [question, before, cut2, summary];
    expect(preserveLatestMessagesOnShrink(prev, incoming, 'claude')).toEqual(incoming);
    expect(reconcileCompactionRows(prev, incoming, 2).rows).toMatchObject([
      question,
      { ...before, __compactClosed: true, __turnId: 2, isStreaming: false },
      cut2,
      summary,
    ]);
  });

  it('keeps an open continuation when a marker arrives or a later marker is missing', () => {
    const question = makeUserMsg('Check');
    const first = makeAssistantMsg('before', { __turnId: 2, __compactClosed: true });
    const middle = makeAssistantMsg('middle', { __turnId: 2, __compactClosed: true });
    const live = makeAssistantMsg('after', { __turnId: 2, isStreaming: true });
    const boundary1 = makeMsg('system', '', { raw: { subtype: 'compact_boundary', uuid: 'b1' } });
    const boundary2 = makeMsg('system', '', { raw: { subtype: 'compact_boundary', uuid: 'b2' } });
    const summary = makeUserMsg('summary', { raw: { isCompactSummary: true } });
    expect(reconcileCompactionRows([question, first, live], [question, first, boundary1, summary], 2).rows)
      .toEqual([question, first, boundary1, summary, live]);
    expect(reconcileCompactionRows(
      [question, first, boundary1, summary, middle, boundary2, live],
      [question, first, boundary1, summary, middle],
      2,
    ).rows).toEqual([question, first, boundary1, summary, middle, boundary2, live]);
  });

  it('does not stamp a new turn id onto an older compacted turn before the optimistic prompt arrives', () => {
    const oldQuestion = makeUserMsg('Old');
    const oldBefore = makeAssistantMsg('old before');
    const boundary = makeMsg('system', '', { raw: { subtype: 'compact_boundary' } });
    const oldAfter = makeAssistantMsg('old after');
    const pending = makeUserMsg('Next', { isOptimistic: true });
    const staleSnapshot = [oldQuestion, oldBefore, boundary, oldAfter];
    expect(reconcileCompactionRows([...staleSnapshot, pending], staleSnapshot, 2)).toEqual({
      rows: staleSnapshot,
      afterCompaction: false,
    });

    const olderSameText = makeUserMsg('Continue', { raw: { clientMessageId: 'old-send' } });
    const summarySameText = makeUserMsg('Continue', { raw: { isCompactSummary: true } });
    const pendingSameText = makeUserMsg('Continue', { isOptimistic: true, raw: { clientMessageId: 'new-send' } });
    const olderWithSummary = [olderSameText, oldBefore, boundary, summarySameText, oldAfter];
    expect(reconcileCompactionRows([...olderWithSummary, pendingSameText], olderWithSummary, 2)).toEqual({
      rows: olderWithSummary,
      afterCompaction: false,
    });
  });

  it('aligns both sides of a cut even when the split prefix has more rows than the local transcript', () => {
    const question = makeUserMsg('Check');
    const a = makeAssistantMsg('A', { raw: { uuid: 'a' } });
    const split = [question, a, makeAssistantMsg('B'), makeAssistantMsg('C')];
    const joined = [question, { ...a, content: 'ABC' }];
    const boundary = makeMsg('system', '', { raw: { subtype: 'compact_boundary', uuid: 'cut' } });
    const summary = makeUserMsg('summary', { raw: { isCompactSummary: true, uuid: 'summary' } });
    const tail = [boundary, summary, makeAssistantMsg('ABC', { raw: { uuid: 'final' } })];
    expect(preserveLatestMessagesOnShrink([...split, ...tail], joined, 'claude')).toEqual([...joined, ...tail]);
    for (const length of [0, 1, 2]) {
      const prefix = [...split, ...tail.slice(0, length)];
      expect(preserveLatestMessagesOnShrink([...joined, ...tail], prefix, 'claude')).toEqual([...split, ...tail]);
    }
    const later = [makeUserMsg('Next'), makeAssistantMsg('Done')];
    expect(preserveLatestMessagesOnShrink([...joined, ...tail, ...later], [...split, ...tail], 'claude'))
      .toEqual([...split, ...tail, ...later]);
    const withoutSummary = [...joined, boundary, tail[2]];
    expect(preserveLatestMessagesOnShrink(withoutSummary, [...joined, boundary, summary], 'claude'))
      .toEqual([...joined, ...tail]);
    const differentCut = makeMsg('system', '', { raw: { subtype: 'compact_boundary', uuid: 'other' } });
    expect(preserveLatestMessagesOnShrink(withoutSummary, [...joined, differentCut, summary], 'claude'))
      .toEqual([...joined, differentCut, summary]);
  });

  it('keeps an unstamped history continuation when replay stops at or just before the boundary', () => {
    const rows = [makeUserMsg('question'), makeAssistantMsg('ok'),
      makeMsg('system', '', { raw: { subtype: 'compact_boundary' } }), makeAssistantMsg('ok')];
    for (const count of [2, 3]) {
      expect(preserveLatestMessagesOnShrink(rows, rows.slice(0, count), 'claude')).toEqual(rows);
    }
  });

  it('keeps a repeated reply after a compaction missing from the snapshot', () => {
    const before = makeAssistantMsg('ok', { __turnId: 7, __compactClosed: true });
    const after = makeAssistantMsg('ok', { __turnId: 7 });
    const prefix = [makeUserMsg('question'), before];
    const boundary = makeMsg('system', '', { raw: { subtype: 'compact_boundary' } });
    const summary = makeUserMsg('summary', { raw: { isCompactSummary: true } });
    for (const row of [boundary, summary]) {
      const prev = [...prefix, row, after];
      expect(preserveLatestMessagesOnShrink(prev, prefix, 'claude')).toEqual(prev);
    }
    const prevWithoutBoundaryRow = [...prefix, after];
    expect(preserveLatestMessagesOnShrink(prevWithoutBoundaryRow, prefix, 'claude')).toEqual(prevWithoutBoundaryRow);

    const snapshot = [makeUserMsg('question'), makeAssistantMsg('ok')];
    const prev = [makeUserMsg('question'), makeAssistantMsg('older'), before, boundary, after];
    expect(preserveLatestMessagesOnShrink(prev, snapshot, 'claude')).toEqual([...snapshot, before, boundary, after]);

    // When the snapshot lacks __compactClosed and prev lacks the marker row, the closed
    // segment matched by compactEnd must still stay isolated from the continuation.
    expect(preserveLatestMessagesOnShrink([makeUserMsg('question'), before, after], snapshot, 'claude'))
      .toEqual([...snapshot, after]);

    // Same isolation when the closed pre-compaction segment carries a non-text block and no UUID.
    const toolBlocks = [{ type: 'tool_use' as const, id: 'call-1', name: 'Bash', input: {} }, { type: 'text' as const, text: 'ok' }];
    const closedWithTool = makeAssistantMsg('ok', { __turnId: 7, __compactClosed: true, raw: { message: { content: toolBlocks } } });
    const snapshotWithTool = [makeUserMsg('question'), makeAssistantMsg('ok', { raw: { message: { content: toolBlocks } } })];
    expect(preserveLatestMessagesOnShrink([makeUserMsg('question'), closedWithTool, after], snapshotWithTool, 'claude'))
      .toEqual([...snapshotWithTool, after]);

    // A JSON-parsed tool_result inside a UUID-less closed segment must still match structurally.
    const toolResult = makeUserMsg('[tool_result]', {
      raw: { message: { content: [{ type: 'tool_result', tool_use_id: 'call-1', content: 'done' }] } },
    });
    const clonedToolResult = JSON.parse(JSON.stringify(toolResult)) as ClaudeMessage;
    const openToolCall = makeAssistantMsg('', {
      __turnId: 7,
      raw: { message: { content: [{ type: 'tool_use', id: 'call-1', name: 'Bash', input: {} }] } },
    });
    const closedToolCall = { ...openToolCall, __compactClosed: true };
    const snapshotWithToolResult = [
      makeUserMsg('question'),
      makeAssistantMsg('', { raw: { message: { content: [{ type: 'tool_use', id: 'call-1', name: 'Bash', input: {} }] } } }),
      clonedToolResult,
      makeAssistantMsg('ok', { raw: { message: { content: toolBlocks } } }),
    ];
    expect(preserveLatestMessagesOnShrink(
      [makeUserMsg('question'), openToolCall, toolResult, closedWithTool, after],
      snapshotWithToolResult,
      'claude',
    )).toEqual([...snapshotWithToolResult, after]);

    // A closed segment ending with a trailing tool_result still separates the next assistant.
    const localQuestion = makeUserMsg('question', { timestamp: '2024-01-01T00:00:00.000Z' });
    const snapshotQuestion = makeUserMsg('question', { timestamp: '2024-01-01T00:00:00.001Z' });
    expect(preserveLatestMessagesOnShrink(
      [localQuestion, closedToolCall, toolResult, after],
      [snapshotQuestion, closedToolCall, clonedToolResult],
      'claude',
    )).toEqual([snapshotQuestion, closedToolCall, clonedToolResult, after]);
  });

  it('retains intermediate tool_result rows when restoring a same-segment continuation', () => {
    const question = makeUserMsg('Check');
    const closed = makeAssistantMsg('before', { __turnId: 2, __compactClosed: true });
    const boundary = makeMsg('system', '', { raw: { subtype: 'compact_boundary', uuid: 'b1' } });
    const summary = makeUserMsg('summary', { raw: { isCompactSummary: true } });
    const toolCall = makeAssistantMsg('', {
      __turnId: 2,
      raw: { message: { content: [{ type: 'tool_use', id: 'call-1', name: 'Bash', input: {} }] } },
    });
    const toolResult = (id: string) => makeUserMsg('[tool_result]', {
      raw: { message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'done' }] } },
    });
    const live = makeAssistantMsg('after', { __turnId: 2, isStreaming: true });
    const result1 = toolResult('call-1');
    const result2 = toolResult('call-2');

    const otherTool = [question, closed, boundary, summary, { ...toolCall, __turnId: undefined }, result2];
    expect(preserveLatestMessagesOnShrink(
      [question, closed, boundary, summary, toolCall, result1, live], otherTool, 'claude',
    )).toEqual(otherTool);

    expect(reconcileCompactionRows(
      [question, closed, boundary, summary, toolCall, result1, live],
      [question, closed, boundary, summary, toolCall],
      2,
    ).rows).toEqual([question, closed, boundary, summary, toolCall, result1, live]);

    expect(reconcileCompactionRows(
      [question, closed, boundary, summary, toolCall, result1, result2, live],
      [question, closed, boundary, summary, toolCall, result1],
      2,
    ).rows).toEqual([question, closed, boundary, summary, toolCall, result1, result2, live]);
  });

  it('preserves shrink tail when list shrinks for codex', () => {
    const oldAssistant = makeAssistantMsg('old response');
    const optimistic = makeUserMsg('new question', { isOptimistic: true });
    const prev = [oldAssistant, optimistic];

    const compactSummary = makeAssistantMsg('compact summary');
    const backendUser = makeUserMsg('new question');
    const next = [compactSummary, backendUser];

    // prev.length = 2, next.length = 2, no shrink
    const result = preserveLatestMessagesOnShrink(prev, next, 'codex');
    expect(result).toBe(next);
  });

  it('does NOT add optimistic duplicate when shrink tail contains optimistic already matched', () => {
    // Compact scenario: backend sends shorter list, optimistic was matched but shrink
    // logic must filter it out to prevent duplicate display.
    const oldAssistant1 = makeAssistantMsg('old response 1');
    const oldAssistant2 = makeAssistantMsg('old response 2');
    const optimistic = makeUserMsg('after compact', { isOptimistic: true });
    const prev = [oldAssistant1, oldAssistant2, optimistic]; // length 3

    const compactSummary = makeAssistantMsg('compact summary');
    const backendUser = makeUserMsg('after compact'); // matches optimistic content
    const next = [compactSummary, backendUser]; // length 2 < 3, triggers shrink

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    // Should NOT add optimistic because nextList already has matching backendUser
    // Current bug: returns [compactSummary, backendUser, optimistic] - duplicate!
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(compactSummary);
    expect(result[1]).toBe(backendUser);
  });

  it('preserves non-optimistic user message in shrink tail when no match in nextList', () => {
    // Shrink scenario where preserved user message is NOT optimistic (history message)
    const oldAssistant = makeAssistantMsg('old response');
    const historyUser = makeUserMsg('history question', { timestamp: '2024-01-01T00:00:00.000Z' });
    const prev = [oldAssistant, historyUser]; // length 2

    const compactSummary = makeAssistantMsg('compact summary');
    const next = [compactSummary]; // length 1 < 2, triggers shrink

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    // Should preserve historyUser because nextList doesn't have matching message
    expect(result).toHaveLength(2);
    expect(result[0]).toBe(compactSummary);
    expect(result[1]).toBe(historyUser);
  });

  it('does NOT duplicate a confirmed user message that the positional shrink tail still holds', () => {
    // The frontend has one more row before the new turn than the snapshot (split vs merged
    // assistant), so the tail slice starts at the already-confirmed (non-optimistic) user row.
    const hi = makeUserMsg('hi');
    const question = makeUserMsg('merge to dev and push');
    const streaming = makeAssistantMsg('', { isStreaming: true, __turnId: 7 });
    const prev = [hi, makeAssistantMsg('part1'), makeAssistantMsg('part2'), question, streaming];

    const backendQuestion = makeUserMsg('merge to dev and push');
    const next = [hi, makeAssistantMsg('part1part2'), backendQuestion];

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    expect(result.filter((m) => m.content === 'merge to dev and push')).toHaveLength(1);
    expect(result).toEqual([...next, streaming]);
  });

  it('does not repeat a merged fragment when the coalesced turn contains a tool call', () => {
    const toolUse = () => makeAssistantMsg('', {
      raw: { message: { content: [{ type: 'tool_use', id: 'cmd-1', name: 'shell_command', input: {} }] } } as any,
    });
    const toolResult = () => makeUserMsg('', {
      raw: { message: { content: [{ type: 'tool_result', tool_use_id: 'cmd-1', content: 'ok' }] } } as any,
    });
    const start = makeUserMsg('start');
    const followUp = makeUserMsg('continue', { isOptimistic: true });
    const reply = makeAssistantMsg('OK', { isStreaming: true, __turnId: 2 });
    const prev = [start, toolUse(), toolResult(), makeAssistantMsg('A'), makeAssistantMsg('B'), followUp, reply];
    const next = [start, toolUse(), toolResult(), makeAssistantMsg('AB')];

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    expect(result.map(m => m.content)).toEqual(['start', '', '', 'AB', 'continue', 'OK']);
  });

  it('keeps a repeated user text from the new turn when the stale snapshot only has the older copy', () => {
    const older = makeUserMsg('continue');
    const newer = makeUserMsg('continue', { isOptimistic: true });
    const prev = [older, makeAssistantMsg('a1'), makeAssistantMsg('a1 extra'), newer];
    const next = [older, makeAssistantMsg('a1')];

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    expect(result.filter((m) => m.content === 'continue')).toHaveLength(2);
    expect(result[result.length - 1]).toBe(newer);
  });

  it('does NOT duplicate a rewritten user prompt in the shrink tail when clientMessageId matches', () => {
    const hi = makeUserMsg('hi', { raw: { clientMessageId: 'cm-1' } });
    const opt = makeUserMsg('@terminal://dev', {
      isOptimistic: true,
      raw: { clientMessageId: 'cm-2', message: { content: [{ type: 'text', text: '@terminal://dev' }] } },
    });
    const streaming = makeAssistantMsg('', { isStreaming: true, __turnId: 8 });
    const prev = [hi, makeAssistantMsg('part1'), makeAssistantMsg('part2'), opt, streaming];

    const expanded = makeUserMsg('Terminal Output:\nhello', {
      raw: { clientMessageId: 'cm-2', message: { content: [{ type: 'text', text: 'Terminal Output:\nhello' }] } },
    });
    const next = [hi, makeAssistantMsg('part1part2'), expanded];

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    expect(result).toEqual([...next, streaming]);
  });

  it.each([
    [{ clientMessageId: 'cm-1' }, { clientMessageId: 'cm-2' }],
    [{ uuid: 'uuid-1' }, { uuid: 'uuid-2' }],
    [{ clientMessageId: 'shared', uuid: 'uuid-1' }, { clientMessageId: 'shared', uuid: 'uuid-2' }],
  ])('keeps a distinct send when reference expansion makes the older prompt share its text (%o, %o)', (olderRaw, newerRaw) => {
    const first = makeUserMsg('@terminal://dev', { raw: olderRaw });
    const pending = makeUserMsg('Terminal Output: hello', { isOptimistic: true, raw: newerRaw });
    const prev = [first, makeAssistantMsg('part1'), makeAssistantMsg('part2'), pending];
    const next = [makeUserMsg('Terminal Output: hello', { raw: olderRaw }), makeAssistantMsg('part1part2')];

    expect(preserveLatestMessagesOnShrink(prev, next, 'claude')).toEqual([...next, pending]);
  });

  it('does not use an unrelated UUID-only history row to suppress a prompt after an expanded reference', () => {
    const history = makeUserMsg('expanded', { raw: { uuid: 'history' } });
    const reference = makeUserMsg('@terminal://dev', { raw: { clientMessageId: 'cm-1' } });
    const latest = makeUserMsg('expanded', { raw: { clientMessageId: 'cm-2' } });
    const previous = [history, makeAssistantMsg('ok'), reference, makeAssistantMsg('a'), makeAssistantMsg('b'), latest];
    const snapshot = [history, makeAssistantMsg('ok'), { ...reference, content: 'expanded' }, makeAssistantMsg('ab')];

    expect(preserveLatestMessagesOnShrink(previous, snapshot, 'claude')).toEqual([...snapshot, latest]);
  });

  const imagePrompt = (src: string, clientMessageId?: string) => makeUserMsg('', {
    raw: { clientMessageId, message: { content: [{ type: 'image', src, mediaType: 'image/png' }] } },
  });

  it('retains only the newer image when a shorter history confirms the first image without IDs', () => {
    const first = imagePrompt('first.png');
    const second = imagePrompt('second.png');
    const reply = makeAssistantMsg('ok');
    const previous = [makeUserMsg('hi'), makeAssistantMsg('a'), makeAssistantMsg('b'), first, reply, second];
    const snapshot = [makeUserMsg('hi'), makeAssistantMsg('ab'), first];

    expect(preserveLatestMessagesOnShrink(previous, snapshot, 'claude')).toEqual([...snapshot, reply, second]);
  });

  it.each(['cm-img', undefined])('preserves an image only until its confirmation (clientMessageId=%s)', id => {
    const hi = makeUserMsg('hi');
    const image = imagePrompt('photo.png', id);
    const pending = { ...image, isOptimistic: true };
    const previous = [hi, makeAssistantMsg('a'), makeAssistantMsg('b'), pending];
    const snapshot = [hi, makeAssistantMsg('ab')];
    const confirmed = [...snapshot, image];

    expect(preserveLatestMessagesOnShrink(previous, snapshot, 'claude')).toEqual([...snapshot, pending]);
    expect(preserveLatestMessagesOnShrink(previous, confirmed, 'claude')).toEqual(confirmed);
  });

  it('does NOT re-append a finalized streaming assistant the snapshot already contains (turn-id match)', () => {
    // Regression for duplicated response: after a turn ends, the finalized bubble
    // keeps its __turnId for the merge-guard window. A background reload snapshot
    // that is transiently shorter must not have that assistant preserved on top of
    // its own copy of the same turn.
    const user = makeUserMsg('question', { timestamp: '2024-01-01T00:00:00.000Z' });
    const finalizedAssistant = makeAssistantMsg('THE ANSWER', { __turnId: 7, isStreaming: false });
    const prev = [user, finalizedAssistant]; // length 2

    // Snapshot from reload: same turn present (backend copy, no __turnId), but the
    // list is momentarily shorter (e.g. tool_result tail not flushed yet).
    const snapshotAssistant = makeAssistantMsg('THE ANSWER');
    const next = [snapshotAssistant]; // length 1 < 2, triggers shrink

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    // Must NOT duplicate the answer.
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(snapshotAssistant);
  });

  it('does NOT re-append a finalized assistant matched by text when turn ids differ', () => {
    const user = makeUserMsg('question', { timestamp: '2024-01-01T00:00:00.000Z' });
    const finalizedAssistant = makeAssistantMsg('duplicated answer', { __turnId: 12 });
    const prev = [user, finalizedAssistant];

    // Backend copy carries no __turnId; only the text identifies it.
    const snapshotAssistant = makeAssistantMsg('duplicated answer');
    const next = [snapshotAssistant];

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    expect(result).toHaveLength(1);
    expect(result[0]).toBe(snapshotAssistant);
  });

  it('still preserves a tail assistant the snapshot does NOT contain', () => {
    // Guard against over-dedup: a genuinely missing turn must still be preserved.
    const user = makeUserMsg('question', { timestamp: '2024-01-01T00:00:00.000Z' });
    const tailAssistant = makeAssistantMsg('unique tail answer', { __turnId: 9 });
    const prev = [user, tailAssistant];

    const unrelated = makeAssistantMsg('a completely different earlier answer');
    const next = [unrelated]; // shorter, and does not contain the tail turn

    const result = preserveLatestMessagesOnShrink(prev, next, 'claude');
    expect(result).toHaveLength(2);
    expect(result[1]).toBe(tailAssistant);
  });
});

// ---------------------------------------------------------------------------
// preserveLastAssistantIdentity — turn ID guards
// ---------------------------------------------------------------------------

describe('preserveLastAssistantIdentity — turn ID guards', () => {
  it('does not merge identity across different turn IDs', () => {
    const prevTs = '2024-01-01T10:00:00.000Z';
    const prev = [makeAssistantMsg('a1', { timestamp: prevTs, __turnId: 1 })];
    const next = [makeAssistantMsg('a2', { timestamp: '2024-01-01T10:00:01.000Z', __turnId: 2 })];

    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    expect(result).toBe(next);
    expect(result[0].timestamp).not.toBe(prevTs);
  });

  it('merges identity when both have same turn ID', () => {
    const prevTs = '2024-01-01T10:00:00.000Z';
    const prev = [makeAssistantMsg('a1', { timestamp: prevTs, __turnId: 1 })];
    const next = [makeAssistantMsg('a1 updated', { timestamp: '2024-01-01T10:00:01.000Z', __turnId: 1 })];

    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    expect(result[0].timestamp).toBe(prevTs);
  });

  it('merges identity when neither has turn ID (backward compat)', () => {
    const prevTs = '2024-01-01T10:00:00.000Z';
    const prev = [makeAssistantMsg('a1', { timestamp: prevTs })];
    const next = [makeAssistantMsg('a1 updated', { timestamp: '2024-01-01T10:00:01.000Z' })];

    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    expect(result[0].timestamp).toBe(prevTs);
  });

  it('blocks merge when only prev has turn ID (streaming vs history)', () => {
    const prevTs = '2024-01-01T10:00:00.000Z';
    const prev = [makeAssistantMsg('streaming', { timestamp: prevTs, __turnId: 1 })];
    const next = [makeAssistantMsg('history snapshot', { timestamp: '2024-01-01T10:00:01.000Z' })];

    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    expect(result).toBe(next);
    expect(result[0].timestamp).not.toBe(prevTs);
  });

  it('blocks merge when only next has turn ID (history vs streaming)', () => {
    const prevTs = '2024-01-01T10:00:00.000Z';
    const prev = [makeAssistantMsg('history', { timestamp: prevTs })];
    const next = [makeAssistantMsg('streaming', { timestamp: '2024-01-01T10:00:01.000Z', __turnId: 2 })];

    const result = preserveLastAssistantIdentity(prev, next, findLastAssistantIndex);
    expect(result).toBe(next);
    expect(result[0].timestamp).not.toBe(prevTs);
  });
});

// ---------------------------------------------------------------------------
// stripDuplicateTrailingToolMessages
// ---------------------------------------------------------------------------

describe('stripDuplicateTrailingToolMessages', () => {
  it('does not inspect historical raw blocks for a text-only tail', () => {
    let reads = 0;
    const earlier = {
      ...makeAssistantMsg('earlier'),
      get raw() {
        reads++;
        return { message: { content: [] } };
      },
    };
    const list = [earlier, makeAssistantMsg('plain text')];
    expect(stripDuplicateTrailingToolMessages(list, 'codex')).toBe(list);
    expect(reads).toBe(0);
  });

  it('removes duplicated trailing tool-only messages in Codex snapshots', () => {
    const list = [
      makeAssistantMsg('', {
        raw: { message: { content: [{ type: 'tool_use', id: 'cmd-1', name: 'shell_command', input: { command: 'Get-ChildItem' } }] } } as any,
      }),
      makeUserMsg('', {
        raw: { message: { content: [{ type: 'tool_result', tool_use_id: 'cmd-1', content: 'ok' }] } } as any,
      }),
      makeAssistantMsg('done'),
      makeAssistantMsg('', {
        raw: { message: { content: [{ type: 'tool_use', id: 'cmd-1', name: 'shell_command', input: { command: 'Get-ChildItem' } }] } } as any,
      }),
      makeUserMsg('', {
        raw: { message: { content: [{ type: 'tool_result', tool_use_id: 'cmd-1', content: 'ok' }] } } as any,
      }),
    ];

    const result = stripDuplicateTrailingToolMessages(list, 'codex');
    expect(result).toHaveLength(3);
    expect(result[2].content).toBe('done');
  });

  it('keeps the first visible tool-only messages when there is no duplicate tail', () => {
    const list = [
      makeAssistantMsg('', {
        raw: { message: { content: [{ type: 'tool_use', id: 'spawn-1', name: 'spawn_agent', input: { agent_type: 'worker' } }] } } as any,
      }),
      makeUserMsg('', {
        raw: { message: { content: [{ type: 'tool_result', tool_use_id: 'spawn-1', content: 'subagent ok' }] } } as any,
      }),
    ];

    const result = stripDuplicateTrailingToolMessages(list, 'codex');
    expect(result).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// ensureStreamingAssistantInList — race condition & fallback
// ---------------------------------------------------------------------------

describe('ensureStreamingAssistantInList', () => {
  // ---- Primary path (refs valid) ----

  it('returns resultList unchanged when streaming assistant already in resultList', () => {
    const prev = [makeAssistantMsg('streaming', { __turnId: 1, isStreaming: true })];
    const result = [makeAssistantMsg('streaming', { __turnId: 1, isStreaming: true })];

    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, true, 1);
    expect(list).toBe(result);
    expect(streamingIndex).toBe(0);
  });

  it('appends streaming assistant from prev when missing from result (primary path)', () => {
    const streamingMsg = makeAssistantMsg('streaming content', { __turnId: 1, isStreaming: true });
    const prev = [makeUserMsg('q'), streamingMsg];
    const result = [makeUserMsg('q')];

    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, true, 1);
    expect(list).toHaveLength(2);
    expect(list[1]).toBe(streamingMsg);
    expect(streamingIndex).toBe(1);
  });

  // ---- Fallback path (refs cleared — race condition) ----

  it('recovers streaming assistant from prevList when refs are already cleared', () => {
    const streamingMsg = makeAssistantMsg('last streamed', { __turnId: 5, isStreaming: true });
    const prev = [makeUserMsg('q'), streamingMsg];
    const result = [makeUserMsg('q')];

    // Simulate race: isStreaming=false, turnId=0 (cleared by onStreamEnd)
    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, false, 0);
    expect(list).toHaveLength(2);
    expect(list[1]).toBe(streamingMsg);
    expect(streamingIndex).toBe(1);
  });

  it('does NOT recover non-streaming assistant from prevList when refs are cleared', () => {
    const finishedMsg = makeAssistantMsg('done', { __turnId: 5, isStreaming: false });
    const prev = [makeUserMsg('q'), finishedMsg];
    const result = [makeUserMsg('q')];

    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, false, 0);
    expect(list).toBe(result);
    expect(streamingIndex).toBe(-1);
  });

  it('does NOT recover assistant without __turnId from prevList when refs are cleared', () => {
    const noTurnMsg = makeAssistantMsg('old msg', { isStreaming: true });
    const prev = [makeUserMsg('q'), noTurnMsg];
    const result = [makeUserMsg('q')];

    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, false, 0);
    expect(list).toBe(result);
    expect(streamingIndex).toBe(-1);
  });

  it('does not duplicate when resultList already contains the streaming assistant (fallback)', () => {
    const streamingMsg = makeAssistantMsg('streaming', { __turnId: 3, isStreaming: true });
    const prev = [streamingMsg];
    const result = [makeAssistantMsg('streaming', { __turnId: 3 })];

    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, false, 0);
    expect(list).toBe(result);
    expect(streamingIndex).toBe(-1);
  });

  it('returns resultList unchanged when prevList has no streaming assistant and refs cleared', () => {
    const prev = [makeUserMsg('q'), makeAssistantMsg('done', { isStreaming: false })];
    const result = [makeUserMsg('q')];

    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, false, 0);
    expect(list).toBe(result);
    expect(streamingIndex).toBe(-1);
  });

  it('does not duplicate when the snapshot copy matches by TEXT but lacks __turnId (primary path)', () => {
    // Regression for duplicated response: the backend's persisted copy carries a
    // fresh timestamp and no __turnId. A turn-id-only check would append the
    // streaming bubble on top of it. Text match must recognize it as present.
    const streamingMsg = makeAssistantMsg('THE ANSWER', { __turnId: 4, isStreaming: true });
    const prev = [makeUserMsg('q'), streamingMsg];
    const backendCopy = makeAssistantMsg('THE ANSWER', { timestamp: '2024-09-09T09:09:09.000Z' });
    const result = [makeUserMsg('q'), backendCopy];

    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, true, 4);
    expect(list).toBe(result);
    expect(streamingIndex).toBe(1);
  });

  it('does not duplicate when the snapshot copy matches by TEXT but lacks __turnId (fallback path)', () => {
    const streamingMsg = makeAssistantMsg('THE ANSWER', { __turnId: 8, isStreaming: true });
    const prev = [makeUserMsg('q'), streamingMsg];
    const backendCopy = makeAssistantMsg('THE ANSWER', { timestamp: '2024-09-09T09:09:09.000Z' });
    const result = [makeUserMsg('q'), backendCopy];

    // Refs cleared → fallback path.
    const { list, streamingIndex } = ensureStreamingAssistantInList(prev, result, false, 0);
    expect(list).toBe(result);
    expect(streamingIndex).toBe(-1);
  });

  it('does not re-append a shifted empty placeholder or closed row when compaction appears', () => {
    const question = makeUserMsg('q');
    const steerBubble = makeUserMsg('steer', { steered: true, steerId: 's1' });
    const boundary = makeMsg('system', '', { raw: { subtype: 'compact_boundary' } });
    const emptyPlaceholder = makeAssistantMsg('', { __turnId: 4, isStreaming: true });
    expect(ensureStreamingAssistantInList(
      [question, steerBubble, emptyPlaceholder],
      [question, boundary],
      true,
      4,
    ).list).toEqual([question, boundary]);

    const blocks = [{ type: 'text' as const, text: 'before' }];
    const liveBefore = makeAssistantMsg('before', { __turnId: 4, isStreaming: true, raw: { message: { content: blocks } } });
    const closedBefore = { ...liveBefore, isStreaming: false, __compactClosed: true };
    const compacted = [question, closedBefore, boundary];
    expect(ensureStreamingAssistantInList(
      [question, steerBubble, liveBefore],
      compacted,
      true,
      4,
    ).list).toBe(compacted);

    // A second compaction with shifted indexes (steer bubble removed) must not re-append the closed middle row.
    const boundary2 = makeMsg('system', '', { raw: { subtype: 'compact_boundary', uuid: 'b2' } });
    const middleBlocks = [{ type: 'text' as const, text: 'middle' }];
    const liveMiddle = makeAssistantMsg('middle', {
      __turnId: 4,
      isStreaming: true,
      raw: { uuid: 'mid-1', message: { content: middleBlocks } },
    });
    const closedMiddle = { ...liveMiddle, isStreaming: false, __compactClosed: true };
    const secondCompacted = [question, closedBefore, boundary, closedMiddle, boundary2];
    expect(ensureStreamingAssistantInList(
      [question, steerBubble, closedBefore, boundary, liveMiddle],
      secondCompacted,
      true,
      4,
    ).list).toBe(secondCompacted);

    // A different closed row shifted into slot i must not suppress a genuinely live continuation.
    const liveAfter = makeAssistantMsg('after', {
      __turnId: 4,
      isStreaming: true,
      raw: { uuid: 'after-1', message: { content: [{ type: 'text', text: 'after' }] } },
    });
    const withoutLiveAfter = [question, closedBefore, boundary, closedMiddle, boundary2];
    expect(ensureStreamingAssistantInList(
      [question, closedBefore, boundary, liveAfter],
      withoutLiveAfter,
      true,
      4,
    ).list).toEqual([...withoutLiveAfter, liveAfter]);
  });
});

// ---------------------------------------------------------------------------
// preserveStreamingAssistantContent — raw blocks protection
//
// Root cause being tested:
//   After Phase-1 fix, [MESSAGE] is no longer sent for pure-text streaming turns.
//   [USAGE] and other minor backend pushes still trigger updateMessages which
//   carries a *stale* raw snapshot (shorter text blocks than what segments have
//   already accumulated).  preserveStreamingAssistantContent guards .content
//   (the string), but NOT .raw.message.content blocks.  MarkdownBlock renders
//   from blocks, so a stale backend raw overwrites the streamed raw, producing
//   the "ABCDE → ABC → ABCDEF" flicker visible to users.
// ---------------------------------------------------------------------------

describe('preserveStreamingAssistantContent — raw blocks protection', () => {
  it('uses nested blocks on both sides, including thinking stored in the text field', () => {
    const flat = [{ type: 'text' as const, text: 'flat snapshot' }];
    const previous = makeAssistantMsg('', { raw: {
      content: [{ type: 'text', text: 'stale flat text' }],
      message: { content: [{ type: 'thinking', text: 'plan ahead' }, { type: 'text', text: 'full reply' }] },
    } });
    const incoming = makeAssistantMsg('', { raw: {
      content: flat,
      message: { content: [{ type: 'text', text: 'full' }, { type: 'thinking', thinking: 'plan' }] },
    } });
    const [merged] = preserveStreamingAssistantContent(
      [previous], [incoming], ref(true), ref(''), findLastAssistantIndex, patchAssistantForStreaming,
    );
    expect(merged.raw).toEqual({
      content: flat,
      message: { content: [{ type: 'text', text: 'full reply' },
        { type: 'thinking', thinking: 'plan ahead', text: 'plan ahead' }] },
    });
  });

  // Helper: extract text from raw blocks
  const getRawTextAt = (msg: ClaudeMessage, blockIdx = 0): string | undefined =>
    ((msg.raw as any)?.message?.content?.[blockIdx] as any)?.text;

  it('protects raw text blocks from backend regression when content string is also protected', () => {
    // Simulates: segments accumulated "ABCDE", backend snapshot has raw.text="ABC"
    // preserveStreamingAssistantContent kicks in for content (prev>next length)
    // but must ALSO protect the raw text block, not just the .content string.
    const prev = [makeAssistantMsg('ABCDE', {
      isStreaming: true,
      raw: { message: { content: [{ type: 'text', text: 'ABCDE' }] } } as any,
    })];
    const next = [makeAssistantMsg('ABC', {
      raw: { message: { content: [{ type: 'text', text: 'ABC' }] } } as any,
    })];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref('ABCDE'),
      findLastAssistantIndex, patchAssistantForStreaming,
    );

    // .content string already guarded by existing logic
    expect(result[0].content).toBe('ABCDE');
    // raw blocks must also reflect the longer streamed value — not the stale backend value
    expect(getRawTextAt(result[0], 0)).toBe('ABCDE');
  });

  it('protects raw text blocks even when backend content length equals streamed length', () => {
    // Edge case: backend content string matches streamingContentRef length
    // so current impl returns nextList unchanged (no content protection).
    // But raw.text may still be stale (same length ≠ same content).
    // Scenario: streamingContentRef="ABCDE", backend.content="ABCDE", backend.raw.text="ABC"
    const prev = [makeAssistantMsg('ABCDE', {
      isStreaming: true,
      raw: { message: { content: [{ type: 'text', text: 'ABCDE' }] } } as any,
    })];
    const next = [makeAssistantMsg('ABCDE', {
      raw: { message: { content: [{ type: 'text', text: 'ABC' }] } } as any,
    })];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref('ABCDE'),
      findLastAssistantIndex, patchAssistantForStreaming,
    );

    // raw text block must not regress to shorter stale value
    expect(getRawTextAt(result[0], 0)).toBe('ABCDE');
  });

  it('injects new tool_use from backend while keeping streamed text block intact', () => {
    // Simulates: text streaming "ABCDE" ongoing; backend pushes snapshot with
    // stale text "AB" + a newly-appeared tool_use block.
    // Expected: text block stays "ABCDE", tool_use block is preserved.
    const prev = [makeAssistantMsg('ABCDE', {
      isStreaming: true,
      raw: {
        message: {
          content: [{ type: 'text', text: 'ABCDE' }],
        },
      } as any,
    })];
    const next = [makeAssistantMsg('AB', {
      raw: {
        message: {
          content: [
            { type: 'text', text: 'AB' },
            { type: 'tool_use', id: 'tu-1', name: 'Read', input: { path: '/foo' } },
          ],
        },
      } as any,
    })];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref('ABCDE'),
      findLastAssistantIndex, patchAssistantForStreaming,
    );

    const blocks = (result[0].raw as any)?.message?.content as any[];
    expect(blocks).toHaveLength(2);
    // text block: streamed value wins
    expect(blocks[0].type).toBe('text');
    expect(blocks[0].text).toBe('ABCDE');
    // tool_use block: kept from backend (it was not in prev)
    expect(blocks[1].type).toBe('tool_use');
    expect(blocks[1].id).toBe('tu-1');
  });

  it('does not regress thinking block raw content when backend has shorter thinking', () => {
    // Same scenario as text, but for thinking blocks
    const longThinking = 'A'.repeat(200);
    const shortThinking = 'A'.repeat(50);
    const prev = [makeAssistantMsg('answer', {
      isStreaming: true,
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: longThinking },
            { type: 'text', text: 'answer' },
          ],
        },
      } as any,
    })];
    const next = [makeAssistantMsg('ans', {
      raw: {
        message: {
          content: [
            { type: 'thinking', thinking: shortThinking },
            { type: 'text', text: 'ans' },
          ],
        },
      } as any,
    })];

    const result = preserveStreamingAssistantContent(
      prev, next, ref(true), ref('answer'),
      findLastAssistantIndex, patchAssistantForStreaming,
    );

    const blocks = (result[0].raw as any)?.message?.content as any[];
    expect(blocks[0].type).toBe('thinking');
    expect((blocks[0].thinking as string).length).toBe(longThinking.length);
    expect(blocks[1].text).toBe('answer');
  });
});

// ---------------------------------------------------------------------------
// mergeRawBlocksForFinalization — structural survivors keep their position
// ---------------------------------------------------------------------------

const rawWithBlocks = (blocks: unknown[]): Record<string, unknown> => ({
  message: { content: blocks },
});

const toolUse = (id: string): Record<string, unknown> => ({
  type: 'tool_use', id, name: 'Bash', input: { command: 'ls' },
});

const textBlock = (text: string): Record<string, unknown> => ({ type: 'text', text });

const blocksOf = (raw: unknown): unknown[] =>
  ((raw as Record<string, unknown>)?.message as { content?: unknown[] })?.content ?? [];

const typesOf = (raw: unknown): string[] =>
  blocksOf(raw).map((block) => (block as { type?: string })?.type ?? '?');

describe('mergeRawBlocksForFinalization', () => {
  it('preserves nested block order and flat metadata on repeated serialized snapshots', () => {
    const result = { type: 'tool_result', tool_use_id: 'a', content: 'done' };
    const previous = rawWithBlocks([toolUse('a'), result, textBlock('答🧩')]);
    const updatedTool = { ...toolUse('a'), input: { command: 'pwd' } };
    const snapshot = {
      uuid: 'backend',
      content: [textBlock('flat')],
      message: { stop_reason: 'end_turn', content: [updatedTool, textBlock('答')] },
    };
    const encoded = JSON.stringify(snapshot);
    const merged = mergeRawBlocksForFinalization(JSON.stringify(previous), encoded);
    expect(merged).toEqual({
      ...snapshot,
      message: { stop_reason: 'end_turn', content: [updatedTool, result, textBlock('答🧩')] },
    });
    expect(mergeRawBlocksForFinalization(merged, encoded)).toEqual(merged);
  });

  it('keeps distinct images with the same length and data URL prefix', () => {
    const prefix = `data:image/png;base64,${'A'.repeat(100)}`;
    const first = { type: 'image', src: `${prefix}B` };
    const second = { type: 'image', src: `${prefix}C` };

    expect(blocksOf(mergeRawBlocksForFinalization(rawWithBlocks([first]), rawWithBlocks([second]))))
      .toEqual([first, second]);
  });

  it('keeps streamed text when the backend reorders thinking and text', () => {
    const previous = rawWithBlocks([
      { type: 'thinking', thinking: 'private reasoning' },
      textBlock('answer with the final suffix'),
    ]);
    const backend = rawWithBlocks([
      textBlock('answer'),
      { type: 'thinking', thinking: 'private' },
    ]);

    expect(blocksOf(mergeRawBlocksForFinalization(previous, backend))).toEqual([
      textBlock('answer with the final suffix'),
      { type: 'thinking', thinking: 'private reasoning', text: 'private reasoning' },
    ]);
  });

  it('does not fill empty visible text with reasoning', () => {
    const previous = rawWithBlocks([{ type: 'thinking', thinking: 'private reasoning' }]);
    const backend = rawWithBlocks([textBlock(''), { type: 'thinking', thinking: 'private' }]);

    expect(blocksOf(mergeRawBlocksForFinalization(previous, backend))[0]).toEqual(textBlock(''));
  });

  it('recognises exactly the mirrored set of block types', () => {
    // Java keeps its own copy of these rules in MessageStructure.structuralBlockKey
    // and cannot share this code. This list is the contract between them: adding a
    // block type on one side alone fails here (or in MessageStructureTest), which
    // is the only warning available before the two silently disagree about which
    // blocks are structural — Java's copy decides whether a history reload is
    // dropped, this one whether a tool card survives a finalize merge.
    expect([...STRUCTURAL_BLOCK_TYPES]).toEqual(['tool_use', 'tool_result', 'attachment', 'image']);

    // Every advertised type must actually produce a key. The UI holds each
    // candidate block and the backend omits it, so a type that stops being
    // recognised shows up as a survivor the merge failed to keep.
    for (const type of STRUCTURAL_BLOCK_TYPES) {
      const block = {
        type,
        id: 'probe',
        tool_use_id: 'probe',
        fileName: 'probe',
        src: 'probe',
      };
      const merged = mergeRawBlocksForFinalization(
        rawWithBlocks([block]),
        rawWithBlocks([{ type: 'text', text: 'final' }]),
      );
      expect(typesOf(merged), `type ${type} must be recognised`).toContain(type);
    }
  });

  it('rejects empty and non-string identities like the Java mirror', () => {
    // Pinned against MessageStructure.structuralBlockKey: an empty or non-string
    // identity field yields no key on either side. Exercised through the merge:
    // an unidentifiable block must NOT survive when the backend omits it.
    const merged = mergeRawBlocksForFinalization(
      rawWithBlocks([
        { type: 'image', src: '' },
        { type: 'tool_use', id: 123, name: 'Bash' },
      ]),
      rawWithBlocks([{ type: 'text', text: 'final' }]),
    );
    expect(typesOf(merged)).toEqual(['text']);
  });

  it('keeps a tool_use the backend snapshot dropped, above the final text', () => {
    // The pending snapshot lags: it carries only the trailing text, while the UI
    // already observed the tool call that preceded it. Appending the survivor
    // would jump the tool card below the answer it produced.
    const previous = rawWithBlocks([toolUse('tool-1'), textBlock('partial')]);
    const backend = rawWithBlocks([textBlock('final answer')]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['tool_use', 'text']);
    expect((blocksOf(merged)[0] as { id: string }).id).toBe('tool-1');
    expect((blocksOf(merged)[1] as { text: string }).text).toBe('final answer');
  });

  it('anchors a survivor to the backend block it sat below', () => {
    // Backend grew a tool_use the UI never saw. The survivor's position is defined
    // by its anchor (tool-1), not by its old index, so it must stay directly after
    // tool-1 rather than drifting a slot.
    const previous = rawWithBlocks([toolUse('tool-1'), toolUse('tool-2')]);
    const backend = rawWithBlocks([toolUse('tool-1'), toolUse('tool-3')]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['tool_use', 'tool_use', 'tool_use']);
    const ids = blocksOf(merged).map((block) => (block as { id: string }).id);
    expect(ids).toEqual(['tool-1', 'tool-2', 'tool-3']);
  });

  it('keeps a survivor that sat above every backend block at the front', () => {
    const previous = rawWithBlocks([toolUse('tool-1'), textBlock('draft')]);
    const backend = rawWithBlocks([textBlock('answer')]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['tool_use', 'text']);
  });

  it('falls back to the backend when the UI holds no structure to protect', () => {
    const previous = rawWithBlocks([textBlock('draft')]);
    const backend = rawWithBlocks([textBlock('answer')]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['text']);
    expect((blocksOf(merged)[0] as { text: string }).text).toBe('answer');
  });

  it('accepts a JSON string on either side', () => {
    const previous = JSON.stringify(rawWithBlocks([toolUse('tool-1')]));
    const backend = rawWithBlocks([textBlock('answer')]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['tool_use', 'text']);
  });

  it('returns the previous raw when the backend raw cannot be parsed', () => {
    const previous = rawWithBlocks([textBlock('kept')]);

    expect(mergeRawBlocksForFinalization(previous, undefined)).toBe(previous);
    expect(mergeRawBlocksForFinalization(previous, '{not json')).toBe(previous);
  });

  it('treats an image as structural identity, not as payload', () => {
    const src = `data:image/png;base64,${'A'.repeat(4096)}`;
    const previous = rawWithBlocks([{ type: 'image', src }]);
    const backend = rawWithBlocks([textBlock('answer')]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['image', 'text']);
  });

  // A backend snapshot that carries no content array at all still parses — a
  // metadata-only assistant row ({uuid, type, message:{stop_reason}}) is exactly
  // that shape. Every block the UI holds is then unpartnered, and taking the
  // backend as the result would erase the whole streamed turn.
  it('keeps every block when the backend carries no content array', () => {
    const previous = rawWithBlocks([
      textBlock('let me check'),
      toolUse('tool-1'),
      textBlock('the answer'),
    ]);
    const backend = { uuid: 'u1', type: 'assistant', message: { stop_reason: 'end_turn' } };

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['text', 'tool_use', 'text']);
    expect(merged).toMatchObject({ uuid: 'u1' });
  });

  it('keeps every block when the backend content array is empty', () => {
    const previous = rawWithBlocks([textBlock('let me check'), toolUse('tool-1')]);
    const backend = rawWithBlocks([]);

    expect(typesOf(mergeRawBlocksForFinalization(previous, backend)))
      .toEqual(['text', 'tool_use']);
  });

  // The backend dropped only the trailing text while keeping the tool card. The
  // survivor's partner is absent, so it must be re-inserted after its anchor
  // rather than at the front, which would render the answer above the tool call
  // that produced it.
  it('re-inserts a text block the backend dropped after its anchor', () => {
    const previous = rawWithBlocks([
      textBlock('let me check'),
      toolUse('tool-1'),
      textBlock('the answer'),
    ]);
    const backend = rawWithBlocks([textBlock('let me check'), toolUse('tool-1')]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['text', 'tool_use', 'text']);
    expect((blocksOf(merged)[2] as { text: string }).text).toBe('the answer');
  });

  // Pairing is per type, so a thinking block never consumes a text block's
  // partner. Counting the combined text-like sequence would leave the trailing
  // text unpartnered here and emit it twice.
  it('pairs thinking and text against their own type', () => {
    const previous = rawWithBlocks([
      { type: 'thinking', thinking: 'reasoning' },
      textBlock('answer'),
    ]);
    const backend = rawWithBlocks([textBlock('answer')]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['thinking', 'text']);
    expect(blocksOf(merged).filter((block) => (block as { type?: string }).type === 'text'))
      .toHaveLength(1);
  });

  it('counts thinking blocks separately when choosing survivors', () => {
    const previous = rawWithBlocks([
      { type: 'thinking', thinking: 'first pass' },
      { type: 'thinking', thinking: 'second pass' },
    ]);
    const backend = rawWithBlocks([{ type: 'thinking', thinking: 'first pass' }]);

    const merged = mergeRawBlocksForFinalization(previous, backend);

    expect(typesOf(merged)).toEqual(['thinking', 'thinking']);
  });
});

describe('chooseEndedStreamingContent', () => {
  it('keeps a snapshot that continues the streamed prefix', () => {
    expect(chooseEndedStreamingContent('лайфхак св', 'лайфхак связки с Home Assistant.'))
      .toBe('лайфхак связки с Home Assistant.');
  });

  it('keeps the streamed buffer when the snapshot is shorter or unrelated', () => {
    expect(chooseEndedStreamingContent('полный ответ', 'полный')).toBe('полный ответ');
    expect(chooseEndedStreamingContent('alpha', 'beta and more')).toBe('alpha');
    expect(chooseEndedStreamingContent('', 'only snapshot')).toBe('only snapshot');
  });
});

describe('ensureRawTextCovers', () => {
  it('appends the missing tail onto the last text block', () => {
    const raw = { message: { content: [{ type: 'tool_use', id: 't' }, { type: 'text', text: 'лайфхак св' }] } };
    const covered = ensureRawTextCovers(raw, 'beforeлайфхак связки');
    // joined text is only the text block; a full content that does not start with it is left alone
    expect(covered).toBe(raw);
    const extended = ensureRawTextCovers(raw, 'лайфхак связки с Home Assistant.');
    expect((extended as { message: { content: Array<{ text?: string }> } }).message.content[1].text)
      .toBe('лайфхак связки с Home Assistant.');
  });

  it('pushes a text block after a trailing non-text block or wraps unparseable raw', () => {
    const toolOnlyRaw = { message: { content: [{ type: 'tool_use', id: 't' }] } };
    const withPushedText = ensureRawTextCovers(toolOnlyRaw, 'Hello world') as {
      message: { content: Array<{ type: string; text?: string }> };
    };
    expect(withPushedText.message.content).toEqual([
      { type: 'tool_use', id: 't' },
      { type: 'text', text: 'Hello world' },
    ]);

    const wrapped = ensureRawTextCovers(undefined, 'Hello world');
    expect(wrapped).toEqual({
      message: { content: [{ type: 'text', text: 'Hello world' }] },
    });

    const multiSegmentRaw = {
      message: {
        content: [
          { type: 'text', text: 'Step 1. ' },
          { type: 'tool_use', id: 't' },
          { type: 'text', text: 'Step 2' },
        ],
      },
    };
    const extendedMulti = ensureRawTextCovers(multiSegmentRaw, 'Step 1. Step 2 done.') as {
      message: { content: Array<{ type: string; id?: string; text?: string }> };
    };
    expect(extendedMulti.message.content).toEqual([
      { type: 'text', text: 'Step 1. ' },
      { type: 'tool_use', id: 't' },
      { type: 'text', text: 'Step 2 done.' },
    ]);

    const preToolTextRaw = {
      message: {
        content: [
          { type: 'text', text: 'Step 1. ' },
          { type: 'tool_use', id: 't' },
        ],
      },
    };
    const pushedPostToolSuffix = ensureRawTextCovers(preToolTextRaw, 'Step 1. Step 2 done.') as {
      message: { content: Array<{ type: string; id?: string; text?: string }> };
    };
    expect(pushedPostToolSuffix.message.content).toEqual([
      { type: 'text', text: 'Step 1. ' },
      { type: 'tool_use', id: 't' },
      { type: 'text', text: 'Step 2 done.' },
    ]);
    expect(ensureRawTextCovers(preToolTextRaw, 'Step 1. ')).toBe(preToolTextRaw);
  });
});
