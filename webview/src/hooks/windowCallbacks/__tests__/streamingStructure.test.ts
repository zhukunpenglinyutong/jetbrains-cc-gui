import { expect, it } from 'vitest';
import type { ClaudeMessage } from '../../../types';
import { hasStreamingStructureChanged } from '../streamingStructure';

it('detects edits to a thinking block supplied only as text', () => {
  const thought = (text: string): ClaudeMessage => ({ type: 'assistant', raw: { content: [{ type: 'thinking', text }] } });
  expect(hasStreamingStructureChanged([thought('plan')], [thought('revised')], raw =>
    typeof raw === 'object' && Array.isArray(raw?.content) ? raw.content : [],
  )).toBe(true);
});

it('detects a closed segment without changes to its raw blocks', () => {
  const row: ClaudeMessage = { type: 'assistant', content: 'before' };
  expect(hasStreamingStructureChanged([row], [{ ...row, __compactClosed: true }], () => [])).toBe(true);
});
