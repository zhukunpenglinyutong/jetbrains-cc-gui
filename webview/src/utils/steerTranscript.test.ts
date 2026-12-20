import { describe, expect, it } from 'vitest';
import type { ClaudeMessage, ClaudeContentOrResultBlock } from '../types';
import { captureSteerBoundary, projectSteerTranscript } from './steerTranscript';

const text = (value: string) => ({ type: 'text' as const, text: value });
const assistant = (content: string, blocks: ClaudeContentOrResultBlock[]): ClaudeMessage => ({
  type: 'assistant', content, raw: { uuid: 'assistant', message: { content: blocks }, turnCostUsd: 1 },
  durationMs: 300,
});
const steer = (id: string, rows: ClaudeMessage[]): ClaudeMessage => ({
  type: 'user', content: id, steerId: id, steered: true, steerBoundary: captureSteerBoundary(rows),
});
const blocks = (row: ClaudeMessage) => typeof row.raw === 'object' && row.raw?.message?.content;

describe('steer transcript projection', () => {
  it('does not split a closed assistant for a steer after compaction', () => {
    const before = assistant('before', [text('before')]);
    const boundary: ClaudeMessage = { type: 'system', raw: { subtype: 'compact_boundary' } };
    const summary: ClaudeMessage = { type: 'notification', raw: { isCompactSummary: true } };
    const fold = steer('continue', [before, boundary]);
    expect(fold.steerBoundary).toEqual({ text: '', blockCount: 0 });
    const closedFold = steer('after-close', [{ ...before, __compactClosed: true }]);
    expect(closedFold.steerBoundary).toEqual({ text: '', blockCount: 0, afterClosed: true });
    const waiting = [{ ...before, __compactClosed: true }, closedFold];
    expect(projectSteerTranscript(waiting)).toBe(waiting);
    const next = assistant('next', [text('next')]);
    expect(projectSteerTranscript([waiting[0], next, closedFold]).map(row => row.content))
      .toEqual(['before', 'after-close', 'next']);
    const rows = [before, summary, fold];
    expect(projectSteerTranscript(rows)).toEqual(rows);
  });

  it.each(['', 'Preparing.'])('preserves a confirmed steer at "%s" after the segment closes', prefix => {
    const fold = steer('Use B', [assistant(prefix, prefix ? [text(prefix)] : [])]);
    const combined = prefix + 'Answer B.';
    const closed = { ...assistant(combined, [text(combined)]), __compactClosed: true };
    const marker: ClaudeMessage = { type: 'system', raw: { subtype: 'compact_boundary' } };
    for (const suffix of [[], [marker]]) {
      const rows = projectSteerTranscript([closed, fold, ...suffix]);
      expect(rows.map(row => row.content)).toEqual([
        ...(prefix ? [prefix] : []), 'Use B', 'Answer B.', ...suffix.map(row => row.content),
      ]);
    }
  });

  it('splits serialized assistant blocks and keeps the original metadata on the continuation', () => {
    const serialized = (value: string): ClaudeMessage => ({
      type: 'assistant', content: '', raw: JSON.stringify(assistant(value, [text(value)]).raw),
    });
    const fold = steer('use B', [serialized('before')]);
    const rows = projectSteerTranscript([serialized('beforeafter'), fold]);
    expect(rows.map(m => m.content)).toEqual(['before', 'use B', 'after']);
    expect(blocks(rows[0])).toEqual([text('before')]);
    expect(rows[2].raw).toMatchObject({ uuid: 'assistant', message: { content: [text('after')] } });
    expect(captureSteerBoundary([{ type: 'assistant', raw: 'plain text' }]).text).toBe('plain text');
  });

  it('preserves tools, thinking, and the final footer across successive corrections', () => {
    const tool = { type: 'tool_use' as const, id: 'read', name: 'Read' };
    const thinking = { type: 'thinking' as const, thinking: 'plan' };
    const first = steer('one', [assistant('A', [text('A'), tool]), { type: 'user', content: '[tool_result]' }]);
    const second = steer('two', [assistant('AB', [text('A'), tool, thinking, text('B')]), first]);
    const combined = assistant('ABC', [text('A'), tool, thinking, text('BC')]);
    const original = [combined, first, second];
    const rows = projectSteerTranscript(original);
    expect(rows.map(m => m.content)).toEqual(['A', 'one', 'B', 'two', 'C']);
    expect(blocks(rows[0])).toEqual([text('A'), tool]);
    expect(blocks(rows[2])).toEqual([thinking, text('B')]);
    expect(blocks(rows[4])).toEqual([text('C')]);
    expect(rows.filter(m => m.durationMs)).toEqual([rows[4]]);
    expect(rows[4].raw).toMatchObject({ uuid: 'assistant', turnCostUsd: 1 });
    expect(original).toHaveLength(3);
    expect(blocks(combined)).toEqual([text('A'), tool, thinking, text('BC')]);
  });

  it('splits a non-streaming row whose text blocks Java joined with newlines', () => {
    // MessageParser.extractFromArrayContent puts "\n" between text blocks.
    const joined = (blocks: ClaudeContentOrResultBlock[]): ClaudeMessage => assistant(
      blocks.flatMap(block => (block.type === 'text' ? [block.text] : [])).join('\n'), blocks);
    const first = { type: 'tool_use' as const, id: 'one', name: 'Read' };
    const second = { type: 'tool_use' as const, id: 'two', name: 'Read' };
    const before = [text('First part'), first, text('Second part'), second];
    const fold = steer('use B', [joined(before)]);
    const rows = projectSteerTranscript([joined([...before, text('Answer to B')]), fold]);
    expect(rows.map(m => m.type)).toEqual(['assistant', 'user', 'assistant']);
    expect(blocks(rows[0])).toEqual(before);
    expect(blocks(rows[2])).toEqual([text('Answer to B')]);
  });

  it('does not manufacture an empty answer before the first delta', () => {
    const early = steer('first', [assistant('', [])]);
    const answer = assistant('answer', [text('answer')]);
    expect(projectSteerTranscript([answer, early]).map(m => m.content)).toEqual(['first', 'answer']);
  });

  it('places a steer dispatched before any assistant row ahead of the answer', () => {
    expect(captureSteerBoundary([])).toEqual({ text: '', blockCount: 0 });
    const early = steer('first', []);
    const answer = assistant('answer', [text('answer')]);
    expect(projectSteerTranscript([answer, early]).map(m => m.content)).toEqual(['first', 'answer']);
  });

  it('keeps corrected snapshots, deferred turns and ordinary questions intact', () => {
    const fold = steer('change', [assistant('old', [text('old')])]);
    const reply = assistant('old answer', [text('old answer')]);
    for (const rows of [
      [assistant('revised', [text('revised')]), fold],
      [reply, { ...fold, steered: false, steerDeferred: true }],
      [reply, { ...fold, steerUnconfirmed: true }],
      [reply, { type: 'user', content: 'new question' }, fold],
    ]) expect(projectSteerTranscript(rows)).toBe(rows);
  });

  it('finds the assistant before a persisted folded steer as the split point', () => {
    const combined = assistant('ABC', [text('A'), text('BC')]);
    const persisted = { type: 'user', content: 'one', raw: { steered: true, steerId: 'one' } };
    const local: ClaudeMessage = {
      type: 'user', content: 'two', steerId: 'two', steered: true,
      steerBoundary: { text: 'AB', blockCount: 1 },
    };
    expect(projectSteerTranscript([combined, persisted, local]).map(m => m.content))
      .toEqual(['AB', 'one', 'two', 'C']);
  });
});
