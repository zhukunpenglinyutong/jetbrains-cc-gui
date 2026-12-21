import { act, renderHook } from '@testing-library/react';
import { useLayoutEffect, useState } from 'react';
import { useMessageQueue } from './useMessageQueue';
import type { QueuedMessage } from './useMessageQueue';
import type { Attachment } from '../components/ChatInputBox/types';
import {
  expandQuoteTokens,
  makeQuoteToken,
  pruneQuoteRegistry,
  registerQuote,
} from '../components/ChatInputBox/utils/quoteRegistry';

describe('useMessageQueue', () => {
  it.each(['direct', 'queued'])('requires explicit retry after a %s bridge refusal even if the model changes', origin => {
    const onExecute = vi.fn(() => 'refused' as 'refused' | 'started');
    const { result, rerender } = renderHook(({ isLoading, retryKey }) => useMessageQueue({
      isLoading, retryKey, onExecute,
    }), { initialProps: { isLoading: false, retryKey: 'model-a' } });
    act(() => { result.current.enqueue('keep me', undefined, origin === 'direct' ? 'refused' : undefined); });
    expect(onExecute).toHaveBeenCalledTimes(origin === 'direct' ? 0 : 1);
    const [queued] = result.current.queue;
    onExecute.mockClear().mockReturnValue('started');
    rerender({ isLoading: true, retryKey: 'model-a' });
    rerender({ isLoading: false, retryKey: 'model-b' });
    expect(onExecute).not.toHaveBeenCalled();
    expect(result.current.queue).toEqual([queued]);
    act(() => { result.current.prioritizeForSend(queued.id); });
    expect(onExecute).toHaveBeenCalledOnce();
    expect(result.current.queue).toEqual([]);
  });

  it('drains later queued sends after another turn without replaying a refused direct send', () => {
    const onExecute = vi.fn(() => 'started' as const);
    const { result, rerender } = renderHook(({ busy, retryKey }) => useMessageQueue({
      isLoading: busy, onExecute, retryKey,
    }), { initialProps: { busy: false, retryKey: 1 } });
    act(() => result.current.enqueue('refused', undefined, { retryKey: 1 }));
    expect(onExecute).not.toHaveBeenCalled();

    rerender({ busy: true, retryKey: 1 });
    act(() => result.current.enqueue('queued during the next turn'));
    rerender({ busy: false, retryKey: 1 });
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('queued during the next turn', undefined, {});
    expect(result.current.queue.map(item => item.content)).toEqual(['refused']);

    rerender({ busy: true, retryKey: 2 });
    rerender({ busy: false, retryKey: 2 });
    expect(onExecute).toHaveBeenLastCalledWith('refused', undefined, {});
    expect(result.current.queue).toEqual([]);
  });

  it('keeps a refused direct send for editing once a newer direct send started', () => {
    const onExecute = vi.fn(() => 'started' as const);
    const { result, rerender } = renderHook(({ busy, retryKey }) => useMessageQueue({
      isLoading: busy, onExecute, retryKey,
    }), { initialProps: { busy: false, retryKey: 1 } });
    act(() => {
      result.current.enqueue('refused', undefined, { retryKey: 1 });
      result.current.noteDirectSend();
    });
    rerender({ busy: true, retryKey: 1 });
    act(() => result.current.enqueue('queued behind the newer turn'));
    rerender({ busy: false, retryKey: 2 });
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('queued behind the newer turn', undefined, {});
    rerender({ busy: true, retryKey: 3 });
    rerender({ busy: false, retryKey: 4 });
    expect(onExecute).toHaveBeenCalledOnce();
    const id = result.current.queue[0].id;
    act(() => { expect(result.current.dequeueForEdit(id)?.content).toBe('refused'); });
    expect(result.current.queue).toEqual([]);
  });

  it('pauses a direct send again if the retry is refused under the new readiness key', () => {
    const onExecute = vi.fn(() => 'blocked' as const);
    const { result, rerender } = renderHook(({ busy, retryKey }) => useMessageQueue({
      isLoading: busy, onExecute, retryKey,
    }), { initialProps: { busy: false, retryKey: 1 } });
    act(() => result.current.enqueue('refused', undefined, { retryKey: 1 }));
    rerender({ busy: false, retryKey: 2 });
    rerender({ busy: true, retryKey: 2 });
    rerender({ busy: false, retryKey: 2 });
    expect(onExecute).toHaveBeenCalledOnce();
  });

  // All six orders of a refused direct send, a local command and a model
  // turn. Editing takes ownership before dispatch, even during a stale drag.
  it.each([
    ['refused', 'local', 'turn'], ['refused', 'turn', 'local'],
    ['local', 'refused', 'turn'], ['local', 'turn', 'refused'],
    ['turn', 'refused', 'local'], ['turn', 'local', 'refused'],
  ])('drains eligible work in order across retries and edits (%s, %s, %s)', (...order) => {
    for (const edit of [undefined, ...order]) {
      for (const retryKey of [0, 1]) {
        const trace = JSON.stringify({ order, edit, retryKey });
        const attempts: string[] = [];
        const onExecute = (content: string) => {
          attempts.push(content);
          return content === 'refused' ? 'blocked' : content === 'local' ? 'handled' : 'started';
        };
        const { result, rerender, unmount } = renderHook(
          props => useMessageQueue({ ...props, onExecute }),
          { initialProps: { isLoading: false, retryKey: 0 } },
        );
        const ids: Record<string, string> = {};
        act(() => { ids.refused = result.current.enqueue('refused', undefined, { retryKey: 0 }); });
        rerender({ isLoading: true, retryKey: 0 });
        act(() => {
          ids.local = result.current.enqueue('local');
          ids.turn = result.current.enqueue('turn');
          if (edit) expect(result.current.dequeueForEdit(ids[edit])?.content, trace).toBe(edit);
          result.current.reorder(order.map(name => ids[name]));
        });
        expect(attempts, trace).toEqual([]);
        const remaining = order.filter(name => name !== edit);
        const eligible = remaining.filter(name => name !== 'refused' || retryKey === 1);
        const turn = eligible.indexOf('turn');
        const firstIdle = turn < 0 ? eligible : eligible.slice(0, turn + 1);
        rerender({ isLoading: false, retryKey });
        expect(attempts, trace).toEqual(firstIdle);

        // An extra render cannot start a second turn or retry a refusal.
        act(() => result.current.reorder(order.map(name => ids[name])));
        expect(attempts, trace).toEqual(firstIdle);
        rerender({ isLoading: true, retryKey });
        rerender({ isLoading: false, retryKey });
        expect(attempts, trace).toEqual(eligible);
        expect(result.current.queue.map(item => item.id), trace).toEqual(edit === 'refused' ? [] : [ids.refused]);
        unmount();
      }
    }
  });

  it('retains the full queued item when dispatch refuses it, and retries only after readiness changes', () => {
    const attachment: Attachment = { id: 'held', fileName: 'held.txt', mediaType: 'text/plain', data: 'aGk=' };
    const onExecute = vi.fn(() => 'blocked' as 'blocked' | 'started');
    const { result, rerender } = renderHook(({ ready }) => useMessageQueue({
      isLoading: false, onExecute, retryKey: ready,
    }), { initialProps: { ready: false } });
    act(() => result.current.enqueue('must survive', [attachment]));
    const held = result.current.queue[0];
    expect(held).toMatchObject({ content: 'must survive', attachments: [attachment] });
    expect(onExecute).toHaveBeenCalledTimes(1);
    rerender({ ready: false });
    expect(onExecute).toHaveBeenCalledTimes(1);
    onExecute.mockReturnValue('started');
    rerender({ ready: true });
    expect(onExecute).toHaveBeenCalledTimes(2);
    expect(result.current.queue).toEqual([]);
  });

  it('does not retry a blocked queue head just because another item moved ahead of it', () => {
    const attempts: string[] = [];
    const { result, rerender } = renderHook(({ retryKey }) => useMessageQueue({
      isLoading: false, retryKey,
      onExecute: content => {
        attempts.push(content);
        return content === 'local' ? 'handled' : 'blocked';
      },
    }), { initialProps: { retryKey: 0 } });
    act(() => {
      result.current.enqueue('first');
      result.current.enqueue('second');
      result.current.enqueue('local');
    });
    const [first, second, local] = result.current.queue;
    act(() => result.current.reorder([second.id, first.id]));
    act(() => result.current.reorder([local.id, first.id]));
    expect(attempts).toEqual(['first', 'second', 'local']);
    expect(result.current.queue).toEqual([first, second]);
    rerender({ retryKey: 1 });
    expect(attempts).toEqual(['first', 'second', 'local', 'first']);
  });

  it('never dispatches the old tail when a refused retry replaces the queue', () => {
    const attempts: string[] = [];
    const { result, rerender } = renderHook(({ isLoading, retryKey }) => useMessageQueue({
      isLoading, retryKey,
      onExecute: content => {
        attempts.push(content);
        if (content !== 'refused') return 'started';
        result.current.clearQueue();
        result.current.enqueue('new session');
        return 'blocked';
      },
    }), { initialProps: { isLoading: true, retryKey: 0 } });
    act(() => {
      result.current.enqueue('refused', undefined, { retryKey: 0 });
      result.current.enqueue('old session');
    });
    rerender({ isLoading: false, retryKey: 1 });
    expect(attempts).toEqual(['refused', 'new session']);
    expect(result.current.queue).toEqual([]);
  });

  it('keeps refused quoted text editable without losing order or quote contents', () => {
    const onExecute = vi.fn(() => 'blocked' as const);
    const { result } = renderHook(() => useMessageQueue({ isLoading: false, onExecute }));
    const quoteId = registerQuote('the complete quoted source');
    const content = `inspect ${makeQuoteToken(quoteId)}`;
    act(() => { result.current.enqueue(content); result.current.enqueue('second'); });
    pruneQuoteRegistry(new Set());
    let edited: QueuedMessage | undefined;
    act(() => { edited = result.current.dequeueForEdit(result.current.queue[0].id); });
    expect(edited?.content).toBe(content);
    expect(edited?.quotes).toBeDefined();
    expect(result.current.queue.map(item => item.content)).toEqual(['second']);
  });

  it('drains locally handled commands without waiting for a model turn', () => {
    const onExecute = vi.fn((_content: string) => 'handled' as const);
    const { result } = renderHook(() => useMessageQueue({ isLoading: false, onExecute }));
    act(() => { result.current.enqueue('/plugins'); result.current.enqueue('/context'); });
    expect(onExecute.mock.calls.map(([content]) => content)).toEqual(['/plugins', '/context']);
    expect(result.current.queue).toEqual([]);
  });

  it('does not resurrect or drop queue changes made by an accepted callback', () => {
    let clearAndEnqueue: () => void = () => {};
    const onExecute = vi.fn(() => { clearAndEnqueue(); return 'started' as const; });
    const { result } = renderHook(() => useMessageQueue({ isLoading: false, onExecute }));
    clearAndEnqueue = () => { result.current.clearQueue(); result.current.enqueue('new session work'); };
    act(() => { result.current.enqueue('old first'); result.current.enqueue('old second'); });
    expect(result.current.queue.map(item => item.content)).toEqual(['new session work']);
    expect(onExecute).toHaveBeenCalledOnce();
  });

  const renderQueue = (initialLoading: boolean) => {
    const onExecute = vi.fn((_content: string, _attachments?: Attachment[], _references?: Record<string, string>) => 'started' as const);
    const hook = renderHook(() => {
      // Drive `isLoading` through real component state so the auto-execute
      // path sees the same setState semantics as production, where
      // executeMessage flips loading back on via setLoading(true).
      const [loading, setLoading] = useState(initialLoading);
      const queueApi = useMessageQueue({
        isLoading: loading,
        onExecute: (content, attachments, fileReferences) => {
          onExecute(content, attachments, fileReferences);
          setLoading(true);
          return 'started';
        },
      });
      return { queueApi, setLoading };
    });
    return { ...hook, onExecute };
  };

  it('executes the queued message once loading finishes', () => {
    const { result, onExecute } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('queued message');
    });
    expect(onExecute).not.toHaveBeenCalled();

    // Regression: the old implementation deferred execution behind a 50ms
    // timer whose cleanup ran on the dequeue's own re-render, cancelling the
    // timer and silently dropping the already-dequeued message.
    act(() => {
      result.current.setLoading(false);
    });

    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onExecute).toHaveBeenCalledWith('queued message', undefined, {});
    expect(result.current.queueApi.queue).toHaveLength(0);
    expect(result.current.queueApi.hasQueuedMessages).toBe(false);
  });

  it('keeps queued messages waiting while loading', () => {
    const { result, onExecute } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('first');
    });
    act(() => {
      result.current.queueApi.enqueue('second');
    });

    expect(onExecute).not.toHaveBeenCalled();
    expect(result.current.queueApi.queue).toHaveLength(2);
  });

  it('executes queued messages one by one across turns', () => {
    const { result, onExecute } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('first');
    });
    act(() => {
      result.current.queueApi.enqueue('second');
    });

    act(() => {
      result.current.setLoading(false);
    });
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onExecute).toHaveBeenCalledWith('first', undefined, {});
    expect(result.current.queueApi.queue).toHaveLength(1);

    act(() => {
      result.current.setLoading(false);
    });
    expect(onExecute).toHaveBeenCalledTimes(2);
    expect(onExecute).toHaveBeenLastCalledWith('second', undefined, {});
    expect(result.current.queueApi.queue).toHaveLength(0);
  });

  it('executes a message enqueued while already idle', () => {
    // Covers the race where the enqueue closure still sees loading=true but
    // the state has already flipped to false — the message must not strand.
    const { result, onExecute } = renderQueue(false);

    act(() => {
      result.current.queueApi.enqueue('late arrival');
    });

    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onExecute).toHaveBeenCalledWith('late arrival', undefined, {});
    expect(result.current.queueApi.queue).toHaveLength(0);
  });

  it('passes attachments through to onExecute', () => {
    const { result, onExecute } = renderQueue(true);
    const attachment: Attachment = { id: 'att-1', fileName: 'notes.txt', mediaType: 'text/plain', data: 'aGk=' };

    act(() => {
      result.current.queueApi.enqueue('with file', [attachment]);
    });
    act(() => {
      result.current.setLoading(false);
    });

    expect(onExecute).toHaveBeenCalledWith('with file', [attachment], {});
  });

  it('does not execute messages removed from the queue', () => {
    const { result, onExecute } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('to be removed');
    });
    act(() => {
      result.current.queueApi.dequeue(result.current.queueApi.queue[0].id);
    });
    act(() => {
      result.current.setLoading(false);
    });

    expect(onExecute).not.toHaveBeenCalled();
  });

  it('clearQueue empties the queue', () => {
    const { result, onExecute } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('doomed');
    });
    act(() => {
      result.current.queueApi.clearQueue();
    });
    act(() => {
      result.current.setLoading(false);
    });

    expect(result.current.queueApi.queue).toHaveLength(0);
    expect(result.current.queueApi.hasQueuedMessages).toBe(false);
    expect(onExecute).not.toHaveBeenCalled();
  });
  it('reorders the queue by ordered ids', () => {
    const { result } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('first');
      result.current.queueApi.enqueue('second');
      result.current.queueApi.enqueue('third');
    });
    const [a, b, c] = result.current.queueApi.queue;
    act(() => {
      result.current.queueApi.reorder([c.id, a.id, b.id]);
    });

    expect(result.current.queueApi.queue.map(m => m.content)).toEqual(['third', 'first', 'second']);
  });

  it('reorder appends items enqueued mid-drag and ignores unknown or duplicate ids', () => {
    const { result } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('first');
      result.current.queueApi.enqueue('second');
      result.current.queueApi.enqueue('third');
    });
    const [a, , c] = result.current.queueApi.queue;
    // 'second' is absent from orderedIds (as if enqueued mid-drag); the
    // unknown and duplicated ids must be dropped without losing anything.
    act(() => {
      result.current.queueApi.reorder([c.id, 'unknown-id', a.id, a.id]);
    });

    expect(result.current.queueApi.queue.map(m => m.content)).toEqual(['third', 'first', 'second']);
  });

  it('dispatches at most one message per idle period until loading flips', () => {
    const onExecute = vi.fn((_content: string, _attachments?: Attachment[]) => 'started' as const);
    const hook = renderHook(() => useMessageQueue({ isLoading: false, onExecute }));

    act(() => {
      hook.result.current.enqueue('first');
      hook.result.current.enqueue('second');
    });

    // The synchronous re-render after the first dispatch must not drain
    // 'second' too — overlapping sends on one Codex thread hit the
    // thread-writer lock conflict.
    expect(onExecute).toHaveBeenCalledTimes(1);
    expect(onExecute).toHaveBeenCalledWith('first', undefined, {});
    expect(hook.result.current.queue.map(m => m.content)).toEqual(['second']);
  });

  it('reopens the single-flight gate through a loading cycle', () => {
    const onExecute = vi.fn((_content: string, _attachments?: Attachment[]) => 'started' as const);
    const hook = renderHook(() => {
      const [loading, setLoading] = useState(false);
      const queueApi = useMessageQueue({ isLoading: loading, onExecute });
      return { queueApi, setLoading };
    });

    act(() => {
      hook.result.current.queueApi.enqueue('only');
    });
    // Dispatch happened (loading never flipped: the execute path bailed).
    expect(onExecute).toHaveBeenCalledTimes(1);

    // A later turn (loading true → false) reopens the gate.
    act(() => {
      hook.result.current.setLoading(true);
    });
    act(() => {
      hook.result.current.setLoading(false);
    });
    expect(onExecute).toHaveBeenCalledTimes(1);

    act(() => {
      hook.result.current.queueApi.enqueue('next round');
    });
    expect(onExecute).toHaveBeenCalledTimes(2);
    expect(onExecute).toHaveBeenLastCalledWith('next round', undefined, {});
  });

  it('dequeueForEdit removes the message and returns its content and attachments', () => {
    const { result } = renderQueue(true);
    const attachment: Attachment = { id: 'att-1', fileName: 'notes.txt', mediaType: 'text/plain', data: 'aGk=' };

    act(() => {
      result.current.queueApi.enqueue('first');
      result.current.queueApi.enqueue('edit me', [attachment]);
      result.current.queueApi.enqueue('third');
    });

    const target = result.current.queueApi.queue[1];
    let removed: QueuedMessage | undefined;
    act(() => {
      removed = result.current.queueApi.dequeueForEdit(target.id);
    });

    expect(removed).toMatchObject({ content: 'edit me', attachments: [attachment] });
    expect(result.current.queueApi.queue.map(m => m.content)).toEqual(['first', 'third']);
    expect(result.current.queueApi.hasQueuedMessages).toBe(true);
  });

  it('dequeueForEdit ignores unknown ids and leaves the queue untouched', () => {
    const { result } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('only');
    });

    let removed: QueuedMessage | undefined;
    act(() => {
      removed = result.current.queueApi.dequeueForEdit('unknown-id');
    });

    expect(removed).toBeUndefined();
    expect(result.current.queueApi.queue.map(m => m.content)).toEqual(['only']);
  });

  it('dequeueForEdit sees the order applied by reorder', () => {
    const { result } = renderQueue(true);

    let removed: QueuedMessage | undefined;
    act(() => {
      result.current.queueApi.enqueue('first');
      result.current.queueApi.enqueue('second');
    });
    const [a, b] = result.current.queueApi.queue;
    act(() => {
      result.current.queueApi.reorder([b.id, a.id]);
      removed = result.current.queueApi.dequeueForEdit(b.id);
    });

    expect(removed).toMatchObject({ content: 'second' });
    expect(result.current.queueApi.queue.map(m => m.content)).toEqual(['first']);
  });

  it('peekQueuedMessage does not remove and reports unknown ids', () => {
    const { result } = renderQueue(true);

    let peeked: QueuedMessage | undefined;
    act(() => {
      result.current.queueApi.enqueue('stays');
      peeked = result.current.queueApi.peekQueuedMessage('unknown-id');
    });

    expect(peeked).toBeUndefined();
    expect(result.current.queueApi.queue.map(m => m.content)).toEqual(['stays']);
  });

  it('does not execute a message taken out of the queue for editing', () => {
    const { result, onExecute } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('kept for later');
      result.current.queueApi.enqueue('edit me');
    });
    act(() => {
      result.current.queueApi.dequeueForEdit(result.current.queueApi.queue[1].id);
    });
    act(() => {
      result.current.setLoading(false);
    });

    expect(onExecute).toHaveBeenCalledExactlyOnceWith('kept for later', undefined, {});
  });

  it('never dispatches a message taken for editing just as the turn ended', () => {
    // A click can land after the idle render commits but before its passive
    // effects run; a layout effect fires in exactly that window.
    const onExecute = vi.fn((_content: string, _attachments?: Attachment[]) => 'started' as const);
    const taken: Array<QueuedMessage | undefined> = [];
    const { result, rerender } = renderHook(({ isLoading }: { isLoading: boolean }) => {
      const queueApi = useMessageQueue({ isLoading, onExecute });
      const { queue, dequeueForEdit } = queueApi;
      useLayoutEffect(() => {
        if (!isLoading && taken.length === 0 && queue.length > 0) {
          taken.push(dequeueForEdit(queue[0].id));
        }
      }, [isLoading, queue, dequeueForEdit]);
      return queueApi;
    }, { initialProps: { isLoading: true } });

    act(() => {
      result.current.enqueue('edit me');
      result.current.enqueue('send me');
    });
    rerender({ isLoading: false });

    // The edited message is in the draft now, so sending it too would send it twice.
    expect(taken.map(message => message?.content)).toEqual(['edit me']);
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('send me', undefined, {});
    expect(result.current.queue).toEqual([]);
  });

  it('sends the quotes of a queued message even after the input dropped them', () => {
    const { result, onExecute } = renderQueue(true);
    const id = registerQuote('quoted line');
    let sent = '';
    onExecute.mockImplementation((content: string) => {
      sent = expandQuoteTokens(content);
      return 'started';
    });

    act(() => {
      result.current.queueApi.enqueue(`see ${makeQuoteToken(id)}`);
    });
    // Typing the next message renders the input's tags, which prunes every
    // quote that is not in the input - including the queued one.
    pruneQuoteRegistry(new Set());
    act(() => {
      result.current.setLoading(false);
    });

    expect(sent).toBe('see > quoted line\n');
  });

  it('hands the quote text over with a message taken for editing', () => {
    const { result } = renderQueue(true);
    const id = registerQuote('quoted line');

    act(() => {
      result.current.queueApi.enqueue(`see ${makeQuoteToken(id)}`);
      result.current.queueApi.enqueue('no quote here');
    });
    const [quoted, plain] = result.current.queueApi.queue;

    expect(quoted.quotes).toEqual({ [id]: 'quoted line' });
    expect(plain).not.toHaveProperty('quotes');
  });

  it('dispatches only the queued row when the queue holds all four states', () => {
    const { result, onExecute } = renderQueue(true);
    let ids: string[] = [];

    act(() => {
      ids = [
        result.current.queueApi.enqueue('queued row'),
        result.current.queueApi.enqueue('steering row'),
        result.current.queueApi.enqueue('steered row'),
        result.current.queueApi.enqueue('failed row'),
      ];
    });
    act(() => {
      result.current.queueApi.markSteering(ids[1]);
      result.current.queueApi.markSteered(ids[2]);
      result.current.queueApi.markSteeredFailed(ids[3]);
    });

    // A delivered steer row keeps its terminal state so the user can see what
    // happened to it; only the steering / failed / steered rows stay queued.
    expect(result.current.queueApi.queue.map(item => item.status)).toEqual([
      undefined, 'steering', 'steered', 'steered-failed',
    ]);
    expect(result.current.queueApi.isSteering(ids[1])).toBe(true);
    expect(result.current.queueApi.isSteering(ids[0])).toBe(false);

    act(() => {
      result.current.setLoading(false);
    });

    // No settled row may auto-send; the delivered row keeps its terminal
    // state and is never handed to the dispatcher.
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('queued row', undefined, {});
    expect(result.current.queueApi.queue.map(item => item.content)).toEqual([
      'steering row', 'steered row', 'failed row',
    ]);
  });

  it('refuses to prioritize a steering or settled row for Send now', () => {
    const { result, onExecute } = renderQueue(true);
    let ids: string[] = [];
    act(() => {
      ids = [result.current.queueApi.enqueue('in the turn'), result.current.queueApi.enqueue('waiting')];
    });
    act(() => { result.current.queueApi.markSteering(ids[0]); });
    let prioritized = true;
    act(() => { prioritized = result.current.queueApi.prioritizeForSend(ids[0]); });
    expect(prioritized).toBe(false);
    act(() => { result.current.queueApi.markSteeredFailed(ids[0]); });
    act(() => { prioritized = result.current.queueApi.prioritizeForSend(ids[0]); });
    expect(prioritized).toBe(false);
    act(() => { result.current.setLoading(false); });
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('waiting', undefined, {});
  });

  it('keeps a non-queued row at its original index when the rest are reordered', () => {
    const { result } = renderQueue(true);

    act(() => {
      result.current.queueApi.enqueue('A');
      result.current.queueApi.enqueue('B');
      result.current.queueApi.enqueue('C');
    });
    const [a, b, c] = result.current.queueApi.queue;
    act(() => {
      result.current.queueApi.markSteering(a.id);
    });
    // The drag only reports the draggable ids; A is pinned and must stay at 0.
    act(() => {
      result.current.queueApi.reorder([c.id, b.id]);
    });

    expect(result.current.queueApi.queue.map(item => item.content)).toEqual(['A', 'C', 'B']);
    expect(result.current.queueApi.queue.findIndex(item => item.id === a.id)).toBe(0);
  });

  it('requeues a steered-failed row in place so the dispatcher can pick it up', () => {
    const { result, onExecute } = renderQueue(true);
    const attachment: Attachment = { id: 'att-1', fileName: 'notes.txt', mediaType: 'text/plain', data: 'aGk=' };
    let failedId = '';

    act(() => {
      result.current.queueApi.enqueue('first');
      failedId = result.current.queueApi.enqueue('undelivered', [attachment]);
      result.current.queueApi.enqueue('third');
    });
    act(() => {
      result.current.queueApi.markSteering(failedId);
      result.current.queueApi.markSteeredFailed(failedId);
    });

    act(() => {
      result.current.queueApi.requeue(failedId);
    });

    const requeued = result.current.queueApi.queue[1];
    expect(requeued.id).toBe(failedId);
    expect(requeued.status).toBeUndefined();
    expect(requeued.attachments).toEqual([attachment]);

    act(() => {
      result.current.setLoading(false);
    });
    // It keeps its place, so the older queued row dispatches first.
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('first', undefined, {});

    act(() => {
      result.current.setLoading(false);
    });
    expect(onExecute).toHaveBeenLastCalledWith('undelivered', [attachment], {});
    expect(result.current.queueApi.queue.map(item => item.content)).toEqual(['third']);
  });

  it('requeue ignores a live steering row but releases settled ones', () => {
    // A live attempt owns the row: the state machine still settles it, so
    // requeue must not touch a steering row without the recovery marker.
    // The two settled outcomes are both retryable with ONE call (opinion 5).
    const { result } = renderQueue(true);
    let steeringId = '';
    let unconfirmedId = '';
    let failedId = '';

    act(() => {
      steeringId = result.current.queueApi.enqueue('in flight');
      unconfirmedId = result.current.queueApi.enqueue('sent once');
      failedId = result.current.queueApi.enqueue('failed');
    });
    act(() => {
      result.current.queueApi.markSteering(steeringId);
      result.current.queueApi.markSteering(unconfirmedId);
      result.current.queueApi.markSteeredUnconfirmed(unconfirmedId);
      result.current.queueApi.markSteering(failedId);
      result.current.queueApi.markSteeredFailed(failedId, 'turn_failed');
    });
    act(() => {
      result.current.queueApi.requeue(steeringId);
      result.current.queueApi.requeue(unconfirmedId);
      result.current.queueApi.requeue(failedId);
    });

    expect(result.current.queueApi.queue.find(row => row.id === steeringId)!.status).toBe('steering');
    const unconfirmed = result.current.queueApi.queue.find(row => row.id === unconfirmedId)!;
    expect(unconfirmed.status).toBeUndefined();
    const failed = result.current.queueApi.queue.find(row => row.id === failedId)!;
    expect(failed.status).toBeUndefined();
    expect(failed.steerReason).toBeUndefined();
  });

  it('requeues a marker-carrying steered row without leaving it stuck in review', () => {
    // Opinion 5: the two-step limit came from the dispatching marker surviving
    // the retry — the row looked queued yet the dispatcher skipped it, so a
    // second action was needed. One requeue call now clears status, reason and
    // the recovery marker together, keeping the row in place.
    const { result, onExecute } = renderQueue(true);
    let failedId = '';
    act(() => {
      result.current.queueApi.enqueue('first');
      failedId = result.current.queueApi.enqueue('failed row');
    });
    act(() => {
      result.current.queueApi.markSteering(failedId);
      result.current.queueApi.markSteeredFailed(failedId, 'turn_failed');
    });
    // A restored backup row re-enters the queue carrying the review marker
    // (the cold-restart shape): restore keeps the payload it was handed.
    act(() => { result.current.queueApi.requeue(failedId); });

    const retried = result.current.queueApi.queue.find(item => item.id === failedId)!;
    expect(retried.status).toBeUndefined();
    expect(retried.steerReason).toBeUndefined();
    expect(retried.dispatching).toBeUndefined();
    expect(result.current.queueApi.queue.map(item => item.content)).toEqual(['first', 'failed row']);

    act(() => { result.current.setLoading(false); });
    // Dispatched in queue order (older 'first' runs ahead of the retried row).
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('first', undefined, {});
  });

  it('requeue keeps quotes and draft payload while returning the row to queued', () => {
    const { result } = renderQueue(true);
    let failedId = '';
    act(() => {
      failedId = result.current.queueApi.enqueue('look ' + makeQuoteToken(registerQuote('quoted bit')));
    });
    const before = result.current.queueApi.queue[0];
    act(() => {
      result.current.queueApi.markSteering(failedId);
      result.current.queueApi.markSteeredFailed(failedId);
    });
    act(() => {
      result.current.queueApi.requeue(failedId);
    });
    const after = result.current.queueApi.queue[0];
    expect(after.id).toBe(failedId);
    expect(after.quotes).toEqual(before.quotes);
    expect(after.content).toBe(before.content);
    expect(after.status).toBeUndefined();
  });

  it('restore clears a rejected row in place and re-inserts a missing one at the head', () => {
    const { result } = renderQueue(true);
    let firstId = '';

    act(() => {
      firstId = result.current.queueApi.enqueue('rejected');
      result.current.queueApi.enqueue('second');
    });
    act(() => {
      result.current.queueApi.markSteering(firstId);
    });
    act(() => {
      result.current.queueApi.restore({ ...result.current.queueApi.queue[0] });
    });
    expect(result.current.queueApi.queue.map(item => item.content)).toEqual(['rejected', 'second']);
    expect(result.current.queueApi.queue[0].status).toBeUndefined();
    expect(result.current.queueApi.isSteering(firstId)).toBe(false);

    // A receipt can outlive its row (e.g. the queue was cleared); the copy is
    // re-inserted instead of the message being dropped.
    act(() => {
      result.current.queueApi.clearQueue();
    });
    act(() => {
      result.current.queueApi.restore({
        id: 'gone', content: 'outlived', queuedAt: 1, status: 'steering',
      });
    });
    expect(result.current.queueApi.queue.map(item => item.content)).toEqual(['outlived']);
    expect(result.current.queueApi.queue[0].status).toBeUndefined();
  });
});
