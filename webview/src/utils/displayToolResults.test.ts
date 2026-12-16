import { expect, it } from 'vitest';
import type { ClaudeContentBlock, ClaudeMessage, ToolResultBlock } from '../types';
import { displayToolResults, keepDisplayedLookup } from './displayToolResults';

const call = (name = 'bash'): ClaudeContentBlock => ({ type: 'tool_use', id: 'shared', name });
const use = (...content: ClaudeContentBlock[]): ClaudeMessage => ({ type: 'assistant', raw: { content } });
const receipt = (content: string): ClaudeMessage => ({
  type: 'user', raw: { content: [{ type: 'tool_result', tool_use_id: 'shared', content }] },
});
const blocks = (m: ClaudeMessage) => typeof m.raw === 'object' ? m.raw.content as ClaudeContentBlock[] : [];
const fallback = (): ToolResultBlock => ({ type: 'tool_result', content: 'fallback' });
const lookup = (raw: ClaudeMessage[], visible: ClaudeMessage[]) =>
  displayToolResults(new Set(['shared']), raw, visible, blocks, fallback);

it('separates receipts across turns even while the latest use is pending', () => {
  const a = use(call()), b = use(call());
  const prompt: ClaudeMessage = { type: 'user', content: 'next' };
  const find = lookup([a, receipt('first'), prompt, b], [a, prompt, b]);
  expect(find('shared', 0)?.content).toBe('first');
  expect(find('shared', 2)).toBeNull();
  expect(find('unique', 2)?.content).toBe('fallback');
});

it('resolves reused IDs inside one merged row and declines ambiguous lookups', () => {
  const a = call(), b = call();
  const raw = [use(a), receipt('first'), use(b), receipt('second')];
  const find = lookup(raw, [use(a, b)]);
  expect(find('shared', 0, a)?.content).toBe('first');
  expect(find('shared', 0, b)?.content).toBe('second');
  expect(find('shared', 0)).toBeNull();
  expect(lookup(raw, [use(b)])('shared', 0, b)).toBeNull();
  const read = call('read');
  expect(lookup([use(a, read), receipt('ambiguous')], [use(a, read)])('shared', 0, read)).toBeNull();
});

it('keeps one lookup identity across streaming ticks until a visible receipt changes', () => {
  const ids = new Set(['shared']);
  const tick = (...raw: ClaudeMessage[]) => {
    const visible = raw.filter(message => message.type === 'assistant').map(message => ({ ...message }));
    return { visible, find: displayToolResults(ids, raw, visible, blocks, fallback) };
  };
  const a = use(call()), b = use(call()), firstReceipt = receipt('first');
  const first = tick(a, firstReceipt, b);
  const kept = keepDisplayedLookup(null, first.find, fallback, ids, first.visible, blocks);
  const again = tick(a, firstReceipt, b);
  const same = keepDisplayedLookup(kept, again.find, fallback, ids, again.visible, blocks);
  expect(same.lookup).toBe(kept.lookup);
  expect(same.lookup('shared', 0, blocks(again.visible[0])[0])?.content).toBe('first');
  const done = tick(a, firstReceipt, b, receipt('second'));
  const changed = keepDisplayedLookup(same, done.find, fallback, ids, done.visible, blocks);
  expect(changed.lookup).not.toBe(kept.lookup);
  expect(changed.lookup('shared', 1, blocks(done.visible[1])[0])?.content).toBe('second');
  expect(keepDisplayedLookup(changed, done.find, () => null, ids, done.visible, blocks).lookup).not.toBe(changed.lookup);
});

it.each([100, 1000])('does not reread historical blocks on repeated queries across %i calls', size => {
  const history = Array.from({ length: size }, (_, i) =>
    use({ type: 'tool_use', id: i < 2 ? 'shared' : String(i), name: 'bash' }));
  const raw = history.flatMap((message, i) => [message, {
    type: 'user', raw: { content: [{ type: 'tool_result', tool_use_id: i < 2 ? 'shared' : String(i), content: String(i) }] },
  } as ClaudeMessage]);
  let reads = 0;
  const read = (message: ClaudeMessage) => {
    reads++;
    return blocks(message);
  };
  const ids = new Set(['shared']);
  const lookup = displayToolResults(ids, raw, history, read, fallback);
  const kept = keepDisplayedLookup(null, lookup, fallback, ids, history, read);
  reads = 0;
  for (let i = 0; i < 30; i++) {
    expect(kept.lookup('shared', 0)?.content).toBe('0');
    expect(kept.lookup('shared', 1)?.content).toBe('1');
  }
  expect(reads).toBe(0);
});
