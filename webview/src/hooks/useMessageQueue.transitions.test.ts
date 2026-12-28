import { act, renderHook, waitFor } from '@testing-library/react';
import { makeQuoteToken, pruneQuoteRegistry, registerQuote, snapshotQuotes } from '../components/ChatInputBox/utils/quoteRegistry';
import { queueRecoveryRequest, type QueueRecoveryReply } from './queueRecoveryBridge';
import { useMessageQueue } from './useMessageQueue';

vi.mock('./queueRecoveryBridge', () => ({ queueRecoveryRequest: vi.fn() }));
const request = vi.mocked(queueRecoveryRequest);
const attachment = { id: 'image', fileName: 'screen.png', mediaType: 'image/png', data: 'aGk=' };

afterEach(() => {
  request.mockReset();
  localStorage.clear();
  pruneQuoteRegistry(new Set());
});

it.each(['restore', 'markDispatch'])('ignores a late %s after leaving and reopening the same session', async action => {
  const old = { id: 'from-disk', queuedAt: 1, content: 'saved' };
  let finish: ((reply: QueueRecoveryReply) => void) | undefined;
  request.mockImplementation(async value => {
    if (value.action === 'bind') {
      return { owner: value.sessionId!, candidates: [{ owner: 'closed', revision: 1, items: [old] }] };
    }
    if (value.action === action && !finish) return new Promise(resolve => { finish = resolve; });
    return {};
  });
  const onExecute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ sessionId, transitioning }) => useMessageQueue({
    onExecute, isLoading: transitioning, recoveryScope: { provider: 'codex', sessionId, transitioning },
  }), { initialProps: { sessionId: 'A', transitioning: false } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => {
    if (action === 'restore') result.current.recovery.restore();
    else result.current.enqueue('original A');
  });
  await waitFor(() => expect(finish).toBeDefined());

  for (const sessionId of ['B', 'A']) {
    rerender({ sessionId, transitioning: true });
    act(() => result.current.clearQueue());
    rerender({ sessionId, transitioning: false });
    await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  }
  expect(request.mock.calls.filter(([v]) => v.action === 'bind').map(([v]) => v.sessionId)).toEqual(['A', 'B', 'A']);
  const count = request.mock.calls.length;
  await act(async () => finish!({ items: [old] }));
  expect(request).toHaveBeenCalledTimes(count);
  expect(onExecute).not.toHaveBeenCalled();
  expect(result.current.queue).toEqual([]);
  expect(result.current.recovery).toMatchObject({ busy: false, paused: false, unconfirmed: false });
  act(() => result.current.enqueue('new A'));
  await waitFor(() => expect(onExecute).toHaveBeenCalledExactlyOnceWith('new A', undefined, {}));
});

it('rekeys repeated quotes around file chips without replacing the live draft or unknown tokens', async () => {
  const id = registerQuote('live draft');
  const token = makeQuoteToken(id);
  const unknown = makeQuoteToken('unregistered');
  const other = makeQuoteToken('a-longer-original-id');
  const content = ['📄', token, '@one', other, unknown, token, '@two'].join(' ');
  const saved = {
    id: 'quoted', queuedAt: 1, content, quotes: { [id]: 'from disk', 'a-longer-original-id': 'different' },
    draftFileSpans: ['one', 'two'].map(name => ({
      offset: content.indexOf('@' + name), displayPath: name, absolutePath: '/project/' + name,
    })),
  };
  request.mockImplementation(async value => {
    if (value.action === 'bind') return { owner: 'new', candidates: [{ owner: 'old', revision: 1, items: [saved] }] };
    if (value.action === 'restore') return { items: [structuredClone(saved)] };
    return {};
  });
  const onExecute = vi.fn(() => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({
    isLoading: false, onExecute, recoveryScope: { provider: 'codex', sessionId: 'A', transitioning: false },
  }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  await act(async () => result.current.recovery.restore());
  const [item] = result.current.queue;
  const [first, second] = Object.keys(item.quotes!);
  expect(item.content).toBe(content.replaceAll(token, makeQuoteToken(first)).replace(other, makeQuoteToken(second)));
  expect(snapshotQuotes(token)).toEqual({ [id]: 'live draft' });
  expect(snapshotQuotes(item.content)).toEqual({ [first]: 'from disk', [second]: 'different' });
  expect(item.draftFileSpans?.map(span => span.offset)).toEqual([item.content.indexOf('@one'), item.content.indexOf('@two')]);
  expect(result.current.recovery.paused).toBe(true);
  expect(onExecute).not.toHaveBeenCalled();
  await act(async () => result.current.recovery.resume());
  expect(onExecute).toHaveBeenCalledExactlyOnceWith(item.content, undefined, {});
});

it('retains an editable direct refusal after exactly one explicit retry also fails', () => {
  const onExecute = vi.fn(() => 'refused' as const);
  const { result, rerender } = renderHook(({ isLoading, retryKey }) => useMessageQueue({
    onExecute, isLoading, retryKey,
  }), { initialProps: { isLoading: false, retryKey: 'A' } });
  const metadata = { draftContent: '原稿', fileReferences: { 'one.ts': '/project/one.ts' } };
  act(() => result.current.enqueue('expanded', [attachment], metadata, 'refused'));
  const [item] = result.current.queue;
  rerender({ isLoading: false, retryKey: 'B' });
  expect(onExecute).not.toHaveBeenCalled();
  act(() => { expect(result.current.prioritizeForSend(item.id)).toBe(true); });
  rerender({ isLoading: true, retryKey: 'B' });
  rerender({ isLoading: false, retryKey: 'A' });
  expect(onExecute).toHaveBeenCalledExactlyOnceWith('expanded', [attachment], metadata.fileReferences);
  expect(item).toMatchObject({ ...metadata, attachments: [attachment] });
  act(() => { expect(result.current.dequeueForEdit(item.id)).toBe(item); });
  expect(result.current.queue).toEqual([]);
});

it('does not re-send an unconfirmed steer after another turn or a model switch', () => {
  const onExecute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ isLoading, retryKey }) => useMessageQueue({
    onExecute, isLoading, retryKey,
  }), { initialProps: { isLoading: true, retryKey: 'A' } });
  act(() => {
    const id = result.current.enqueue('keep', [attachment]);
    result.current.markSteering(id, 'attempt');
    result.current.markSteeredUnconfirmed(id);
    result.current.enqueue('later');
  });
  rerender({ isLoading: false, retryKey: 'A' });
  rerender({ isLoading: true, retryKey: 'B' });
  rerender({ isLoading: false, retryKey: 'B' });
  expect(onExecute).toHaveBeenCalledExactlyOnceWith('later', undefined, {});
  const [item] = result.current.queue;
  expect(item).toMatchObject({ status: 'steered-unconfirmed', steerAttemptId: 'attempt', attachments: [attachment] });
  expect(result.current.prioritizeForSend(item.id)).toBe(false);
  act(() => result.current.requeue(item.id));
  expect(onExecute).toHaveBeenCalledTimes(2);
  expect(onExecute).toHaveBeenLastCalledWith('keep', [attachment], {});
  expect(result.current.queue).toEqual([]);
});
