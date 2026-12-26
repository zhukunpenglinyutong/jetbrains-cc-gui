import { describe, expect, it } from 'vitest';
import type { ClaudeMessage } from '../../../types';
import {
  appendOptimisticMessageIfMissing,
  mergeRawBlocksForFinalization,
  preserveLatestMessagesOnShrink,
} from '../messageSync';

const answer = (content: string): ClaudeMessage => ({ type: 'assistant', content });

describe('transcript invariants', () => {
  it.each(['clientMessageId', 'uuid', 'timestamp'])('retains confirmed files on repeated snapshots by %s', key => {
    const user = (id: string, file?: string): ClaudeMessage & { timestamp: string } => ({
      type: 'user', content: 'read', timestamp: id,
      raw: {
        ...(key === 'timestamp' ? {} : { [key]: id }),
        message: { content: [
          ...(file ? [{ type: 'attachment' as const, fileName: file, mediaType: 'text/plain' }] : []),
          { type: 'text', text: 'read' },
        ] },
      },
    });
    const first = user('2026-01-01T00:00:01Z', 'a.txt');
    const second = user('2026-01-01T00:00:02Z', 'b.txt');
    const snapshot = [user(first.timestamp!), answer('OK'), user(second.timestamp!)];
    const local = [first, answer('OK'), second];
    const refreshed = appendOptimisticMessageIfMissing(local, snapshot);
    expect(refreshed).toEqual(local);
    expect(appendOptimisticMessageIfMissing(refreshed, snapshot)).toEqual(local);
    if (key !== 'timestamp') {
      expect(appendOptimisticMessageIfMissing(local, [answer('older'), ...snapshot])).toEqual([answer('older'), ...local]);
    }
    const pending = { ...second, isOptimistic: true };
    expect(appendOptimisticMessageIfMissing([first, pending], snapshot.slice(0, 1))).toEqual([first, pending]);
    const different = user('2026-01-01T00:00:03Z');
    if (key !== 'timestamp') different.timestamp = first.timestamp;
    expect(appendOptimisticMessageIfMissing(local, [different])).toEqual([different]);
    const corrected = user(first.timestamp!, 'corrected.txt');
    expect(appendOptimisticMessageIfMissing(local, [corrected])).toEqual([corrected]);
  });

  it.each([
    ['a', 'first', true],
    ['b', 'first', false],
    ['a', 'second', false],
  ] as const)('matches a background reply by record or SDK message ID (%s, %s)', (uuid, id, distinct) => {
    const raw = (uuid: string, id: string) => ({ uuid, message: { id, content: 'OK' } });
    const snapshot = [{ ...answer('OK'), raw: raw(uuid, id) }];
    const followUp = { ...answer('OK'), __turnId: 2, __interTurn: true, raw: raw('b', 'second') };
    const local = [answer('OK'), followUp];
    expect(preserveLatestMessagesOnShrink(local, snapshot, 'claude'))
      .toEqual(distinct ? [...snapshot, followUp] : snapshot);
  });

  it.each(['s', undefined])('keeps identical replies on opposite sides of a persisted steer (steerId=%s)', steerId => {
    const prompt: ClaudeMessage = { type: 'user', content: 'question' };
    const steer: ClaudeMessage = { type: 'user', content: 'continue', raw: { steered: true, ...(steerId ? { steerId } : {}) } };
    const local = [prompt, answer('OK'), steer, answer('OK')];
    const snapshot = structuredClone(local.slice(0, 3));
    expect(preserveLatestMessagesOnShrink(local, snapshot, 'claude')).toEqual(local);
  });

  it.each([true, false])('keeps a repeated answer with the same turn id across a steer (steer visible=%s)', steerVisible => {
    const prompt: ClaudeMessage = { type: 'user', content: 'question' };
    const first: ClaudeMessage = { ...answer('OK'), __turnId: 3 };
    const steer: ClaudeMessage = { type: 'user', content: 'continue', raw: { steered: true, steerId: 's' } };
    const second: ClaudeMessage = { ...answer('OK'), __turnId: 3 };
    const local = [prompt, first, steer, second];
    const snapshot = structuredClone(steerVisible ? local.slice(0, 3) : local.slice(0, 2));
    expect(preserveLatestMessagesOnShrink(local, snapshot, 'claude')).toEqual(local);
  });

  // Generate two views of one conversation from the same ordered sends. The
  // backend coalesces the first reply and may stop at any later turn boundary.
  it.each(['uuid', 'clientMessageId', 'text'])('preserves the missing suffix on every replay (%s)', identity => {
    for (const repeatedReply of [false, true]) {
      for (let count = 2; count <= 4; count++) {
        const turns = Array.from({ length: count }, (_, i): ClaudeMessage[] => [
          {
            type: 'user', content: 'continue', timestamp: new Date(i * 1000).toISOString(),
            raw: identity === 'text' ? undefined : { [identity]: `send-${i}` },
          },
          answer(repeatedReply ? 'OK' : `reply-${i}`),
        ]).flat();
        for (let parts = 1; parts <= 4; parts++) {
          const start: ClaudeMessage = { type: 'user', content: 'start' };
          const local = [start, ...Array.from({ length: parts }, () => answer('A')), ...turns];
          const expected = [start, answer('A'.repeat(parts)), ...turns];
          for (let end = 2; end <= expected.length; end++) {
            const snapshot = structuredClone(expected.slice(0, end));
            const context = JSON.stringify({ repeatedReply, count, parts, end });
            const result = preserveLatestMessagesOnShrink(local, snapshot, 'claude');
            expect(result, context).toEqual(expected);
            expect(preserveLatestMessagesOnShrink(result, snapshot, 'claude'), context).toEqual(expected);
          }
        }
      }
    }
  });

  it('keeps an unmerged suffix when the snapshot only covers the first fragment', () => {
    const start: ClaudeMessage = { type: 'user', content: 'start' };
    const local = [start, answer('first'), answer('more'), { type: 'user', content: 'continue' }];
    const snapshot = local.slice(0, 2);
    expect(preserveLatestMessagesOnShrink(local, snapshot, 'claude')).toEqual(local);
  });

  it('does not attach a completed answer to an unrelated prompt with the same text', () => {
    const previous: ClaudeMessage = { type: 'user', content: 'continue', raw: { uuid: 'previous' } };
    const snapshot = [{ ...previous, raw: { uuid: 'different' } }];
    expect(preserveLatestMessagesOnShrink([previous, answer('old')], snapshot, 'claude')).toBe(snapshot);
  });

  it('replays calls and results by tool id even when their displayed text repeats', () => {
    const question: ClaudeMessage = { type: 'user', content: 'start' };
    const prompt: ClaudeMessage = { type: 'user', content: 'continue' };
    const tools = ['one', 'two'].flatMap((id): ClaudeMessage[] => [
      { ...answer('Running'), raw: { content: [{ type: 'tool_use', id }] } },
      { type: 'user', content: '[tool_result]', raw: { message: { content: [{ type: 'tool_result', tool_use_id: id }] } } },
    ]);
    const local = [question, answer('A'), answer('B'), prompt, ...tools, answer('done')];
    const expected = [question, answer('AB'), prompt, ...tools, answer('done')];
    for (let end = 3; end <= expected.length; end++) {
      const snapshot = structuredClone(expected.slice(0, end));
      const result = preserveLatestMessagesOnShrink(local, snapshot, 'claude');
      expect(result, `snapshot length ${end}`).toEqual(expected);
      expect(preserveLatestMessagesOnShrink(result, snapshot, 'claude')).toEqual(expected);
    }
  });

  it('retains the visible text of a tool call when only the call has been persisted', () => {
    const prompt: ClaudeMessage = { type: 'user', content: 'continue' };
    const call: ClaudeMessage = { type: 'assistant', raw: { content: [{ type: 'tool_use', id: 'one' }] } };
    const complete = { ...call, content: 'Preparing final text' };
    const result: ClaudeMessage = { type: 'user', raw: { content: [{ type: 'tool_result', tool_use_id: 'one' }] } };
    const local = [answer('A'), answer('B'), prompt, complete, result];
    const snapshot = [answer('AB'), prompt, call];
    expect(preserveLatestMessagesOnShrink(local, snapshot, 'claude')).toEqual([answer('AB'), prompt, complete, result]);
    expect(snapshot[2]).toEqual(call);
  });

  it('keeps a completed tool paired with its result before the next send on a stale reload', () => {
    const start: ClaudeMessage = { type: 'user', content: 'start' };
    const call: ClaudeMessage = { type: 'assistant', raw: { content: [{ type: 'tool_use', id: 'one' }] } };
    const result: ClaudeMessage = { type: 'user', raw: { content: [{ type: 'tool_result', tool_use_id: 'one' }] } };
    const prompt: ClaudeMessage = { type: 'user', content: 'continue' };
    const local = [start, answer('A'), answer('B'), call, result, prompt, answer('OK')];
    const snapshot = [start, { ...call, content: 'AB' }, prompt];
    const merged = preserveLatestMessagesOnShrink(local, snapshot, 'claude');
    expect(merged.indexOf(result)).toBeGreaterThan(0);
    expect(merged.indexOf(result)).toBeLessThan(merged.indexOf(prompt));
    expect(preserveLatestMessagesOnShrink(merged, snapshot, 'claude')).toEqual(merged);
  });

  it('does not restore a stale error just because the snapshot ends on its prompt', () => {
    const prompt: ClaudeMessage = { type: 'user', content: 'start' };
    const snapshot = [prompt];
    expect(preserveLatestMessagesOnShrink([prompt, { type: 'error' }], snapshot, 'claude')).toBe(snapshot);
  });

  it.each(['uuid', 'clientMessageId'])('respects the surviving %s when compaction removes an older identical send', key => {
    const first: ClaudeMessage = { type: 'user', content: 'continue', raw: { [key]: 'first' } };
    const last: ClaudeMessage = { type: 'user', content: 'continue', raw: { [key]: 'last' } };
    const summary: ClaudeMessage = { type: 'user', content: 'summary', raw: { isCompactSummary: true } };
    const snapshot = [summary, { ...last, raw: JSON.stringify(last.raw) }];
    const local = [first, answer('A'), answer('B'), last];
    expect(preserveLatestMessagesOnShrink(local, snapshot, 'claude')).toEqual(snapshot);
  });

  it.each([1, 8])('keeps an optimistic attachment on its own send after %is and replays', second => {
    const file = { type: 'attachment', fileName: 'latest.txt' } as const;
    const text = { type: 'text', text: 'continue' } as const;
    const first: ClaudeMessage = { type: 'user', content: text.text, timestamp: '2026-01-01T00:00:00Z' };
    const latest: ClaudeMessage = {
      ...first, timestamp: '2026-01-01T00:00:01Z', isOptimistic: true,
      raw: { message: { content: [file, text] } },
    };
    const history = [first, answer('OK')];
    const local = [...history, latest];
    const retained = preserveLatestMessagesOnShrink(local, history, 'claude');
    expect(appendOptimisticMessageIfMissing(local, retained)).toEqual(local);
    const confirmed = { ...first, timestamp: `2026-01-01T00:00:0${second}Z`, raw: { message: { content: [text] } } };
    const result = appendOptimisticMessageIfMissing(local, [...history, confirmed]);
    expect(result).toEqual([...history, { ...confirmed, raw: latest.raw }]);
    expect(appendOptimisticMessageIfMissing(local, result)).toEqual(result);
  });

  it.each(['nested', 'flat'])('retains the identity and %s blocks of a serialized confirmation', shape => {
    const file = { type: 'attachment', fileName: 'notes.txt' } as const;
    const text = { type: 'text', text: 'continue' } as const;
    const pending: ClaudeMessage = {
      type: 'user', isOptimistic: true, raw: { message: { content: [file, text] } },
    };
    const raw = (content: unknown[]) => shape === 'nested'
      ? { uuid: 'confirmed', message: { content } }
      : { uuid: 'confirmed', content };
    const confirmation = { type: 'user', raw: JSON.stringify(raw([text])) };
    const result = appendOptimisticMessageIfMissing([pending], [confirmation]);
    expect(result).toEqual([{ type: 'user', raw: raw([file, text]) }]);
  });

  it('keeps a confirmed attachment with its UUID when a client ID repeats', () => {
    const file = { type: 'attachment', fileName: 'one.txt' } as const;
    const prompt = (uuid: string) => ({ type: 'user', raw: { clientMessageId: 'shared', uuid, content: [] } });
    const first = prompt('one');
    const local = { ...first, raw: { ...first.raw, content: [file] } };
    const second = prompt('two');
    expect(appendOptimisticMessageIfMissing([local], [second])).toEqual([second]);
    expect(appendOptimisticMessageIfMissing([local], [answer('older'), first, second])).toEqual([answer('older'), local, second]);
  });

  it('does not confirm a pending send with a different client message id', () => {
    const first: ClaudeMessage = { type: 'user', content: 'continue', raw: { clientMessageId: 'one' } };
    const latest: ClaudeMessage = { ...first, raw: { clientMessageId: 'two' }, isOptimistic: true };
    const history = [first, answer('OK')];
    expect(appendOptimisticMessageIfMissing([...history, latest], history)).toEqual([...history, latest]);
  });

  it('matches an explicit confirmation before a later copy of the same text', () => {
    const file = { type: 'attachment', fileName: 'one.txt' } as const;
    const first: ClaudeMessage = { type: 'user', content: 'continue', raw: { clientMessageId: 'one' } };
    const second = { ...first, raw: { clientMessageId: 'two' } };
    const pending = { ...first, isOptimistic: true, raw: { clientMessageId: 'one', message: { content: [file] } } };
    const result = appendOptimisticMessageIfMissing([pending], [first, second]);
    expect(result).toEqual([{ ...first, raw: pending.raw }, second]);
  });

  it('finalizes any subset of structural blocks once, in order, with the latest payload', () => {
    const blocks = [
      { type: 'tool_use', id: 'one' }, { type: 'tool_result', tool_use_id: 'one' },
      { type: 'image', src: 'image.png' }, { type: 'attachment', fileName: 'notes.txt' },
      { type: 'tool_use', id: 'two' }, { type: 'tool_result', tool_use_id: 'two' },
    ];
    const previous = { message: { content: blocks } };
    for (let mask = 0; mask < 2 ** blocks.length; mask++) {
      const expected = blocks.map((block, i) => (mask & (1 << i)) ? { ...block, updated: true } : block);
      const snapshot = { content: expected.filter(b => 'updated' in b) };
      const merged = mergeRawBlocksForFinalization(previous, snapshot);
      expect(merged, `mask ${mask}`).toEqual({ content: expected });
      expect(mergeRawBlocksForFinalization(merged, snapshot), `replay ${mask}`).toEqual(merged);
    }
  });
});
