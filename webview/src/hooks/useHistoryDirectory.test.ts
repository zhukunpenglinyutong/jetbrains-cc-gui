import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useHistoryDirectory, type DirectoryPage } from './useHistoryDirectory';

const page: DirectoryPage = {
  provider: 'claude', revision: 0,
  info: { pageId: 'page', sessionId: 'chat', mode: 'replace', fromTurn: 2, toTurn: 32,
    totalTurns: 32, hasMore: true, loadedMessageCount: 60 },
};
const prompts = [
  { turn: 0, id: 'one', text: 'same' },
  { turn: 1, id: 'two', text: 'same' },
];

function harness(initial = page) {
  const sent: { requestId: string; id?: string }[] = [];
  window.sendToJava = line => { sent.push(JSON.parse(line.slice(line.indexOf(':') + 1))); };
  const hook = renderHook(p => useHistoryDirectory(p.provider, 'chat', p), { initialProps: initial });
  const reply = (rows: unknown[], request = sent.at(-1)!) => act(() =>
    window.receiveHistoryDirectory?.(request.requestId, '0', '1', JSON.stringify(rows)));
  return { ...hook, sent, reply };
}

afterEach(() => {
  cleanup();
  delete window.sendToJava;
  vi.useRealTimers();
});

it('rejects incomplete transfers, retries and ignores the superseded response', () => {
  const { result, sent, reply } = harness();
  act(() => window.receiveHistoryDirectory?.(sent[0].requestId, '1', '2', ']'));
  expect(result.current.status).toBe('failed');
  act(() => result.current.retry());
  reply(prompts, sent[0]);
  expect(result.current.status).toBe('index');
  reply(prompts);
  expect(result.current.earlier).toEqual(prompts);
  expect(sent).toHaveLength(2);
});

it('keeps only the most recent seek and refuses a result for a different UUID', () => {
  const { result, sent, reply } = harness();
  reply(prompts);
  act(() => result.current.open(0));
  act(() => result.current.open(1));
  const first = [{ type: 'user', raw: { uuid: 'one' }, content: 'same' }];
  reply(first, sent[1]);
  expect(result.current.status).toBe('turn');
  reply(first);
  expect(result.current.status).toBe('failed');
  expect(result.current.selection).toBeNull();
  act(() => result.current.retry());
  expect(sent.at(-1)?.id).toBe('two');
  reply([{ type: 'user', raw: { uuid: 'two' }, content: 'same' }]);
  expect(result.current.selectedIndex).toBe(1);
});

it('drops a preview when normal paging reaches it and resets the index on a same-session replacement', () => {
  const { result, sent, reply, rerender } = harness();
  reply(prompts);
  act(() => result.current.open(1));
  reply([{ type: 'user', raw: { uuid: 'two' } }]);
  expect(result.current.selection?.prompt.id).toBe('two');
  rerender({ ...page, info: { ...page.info, mode: 'prepend', fromTurn: 1 } });
  expect(result.current.selection).toBeNull();
  expect(result.current.earlier).toHaveLength(1);
  expect(sent).toHaveLength(2);
  rerender({ ...page, revision: 1 });
  expect(result.current.earlier).toHaveLength(0);
  expect(sent).toHaveLength(3);
  reply([{ turn: 0, id: 'new', text: 'replacement' }]);
  expect(result.current.earlier[0].id).toBe('new');
});

it('retires a timed out transfer and removes its handler on unmount', () => {
  vi.useFakeTimers();
  const { result, unmount } = harness();
  act(() => vi.advanceTimersByTime(120_000));
  expect(result.current.status).toBe('failed');
  expect(window.receiveHistoryDirectory).toBeUndefined();
  act(() => result.current.retry());
  unmount();
  expect(window.receiveHistoryDirectory).toBeUndefined();
  expect(vi.getTimerCount()).toBe(0);
});

it('reads a native thread index only after the directory opens for that conversation', () => {
  const native: DirectoryPage = { ...page, provider: 'codex', info: { ...page.info, source: 'native' } };
  const { result, sent, reply, rerender } = harness(native);
  expect(sent).toHaveLength(0);
  expect(result.current.status).toBeNull();
  expect(result.current.available).toBe(true);
  act(() => result.current.load());
  expect(result.current.status).toBe('index');
  reply(prompts);
  expect(result.current.earlier).toEqual(prompts);
  rerender({ ...native, revision: 1 });
  expect(sent).toHaveLength(2);
  rerender({ ...native, info: { ...native.info, sessionId: 'other' } });
  rerender(native);
  expect(sent).toHaveLength(3);
});
