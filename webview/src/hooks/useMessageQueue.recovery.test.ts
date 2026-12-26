import { act, renderHook, waitFor } from '@testing-library/react';
import { useMessageQueue } from './useMessageQueue';
import type { QueuedMessage } from './useMessageQueue';
import { queueRecoveryRequest } from './queueRecoveryBridge';
import type { QueueBackup, QueueRecoveryReply } from './queueRecoveryBridge';
import { makeQuoteToken } from '../components/ChatInputBox/utils/quoteRegistry';
import { captureRecoveryAttachments } from '../components/ChatInputBox/hooks/useAttachmentPersistence';
import type { Attachment } from '../components/ChatInputBox/types';

vi.mock('./queueRecoveryBridge', () => ({ queueRecoveryRequest: vi.fn() }));
const request = vi.mocked(queueRecoveryRequest);
const scope = { provider: 'codex', sessionId: 'native-thread', transitioning: false };
const file = { id: 'image', fileName: 'screenshot.png', mediaType: 'image/png', data: 'aGk=' };
let stored: QueuedMessage[];
let candidates: QueueBackup[];
let blobs: Map<string, Attachment>;

function materialize(items: unknown[] = []): QueuedMessage[] {
  return structuredClone(items).map(value => {
    const item = value as QueuedMessage;
    return { ...item, attachments: item.attachments?.map(attachment => {
      const ref = attachment as Attachment & { blobHash?: string };
      const original = ref.blobHash ? blobs.get(ref.blobHash) : attachment;
      if (!original) throw new Error('missing attachment');
      return { id: attachment.id, fileName: attachment.fileName, mediaType: attachment.mediaType, data: original.data };
    }) };
  });
}

beforeEach(() => {
  localStorage.clear();
  stored = [];
  blobs = new Map();
  candidates = [{ owner: 'closed', revision: 1, items: [
    { id: 'old', content: `look ${makeQuoteToken('qold')} @a.ts#L1-L2`, quotes: { qold: 'quoted source' },
      attachments: [file], fileReferences: { 'a.ts#L1-L2': '/project/a.ts' }, queuedAt: 1 },
    { id: 'duplicate-text', content: 'same text', queuedAt: 2 },
    { id: 'uncertain', content: 'may already be sent', dispatching: true, queuedAt: 3 },
  ] }];
  request.mockReset();
  request.mockImplementation(async value => {
    if (value.action === 'bind') return { owner: 'active', revision: 0, candidates };
    if (value.action === 'putAttachment' && value.attachment) {
      const blobHash = `blob-${value.attachment.data}`;
      blobs.set(blobHash, structuredClone(value.attachment));
      return { blobHash };
    }
    if (value.action === 'write') stored = materialize(value.items);
    if (value.action === 'markDispatch') {
      stored = stored.map(item => item.id === value.itemId ? { ...item, dispatching: true } : item);
    }
    if (value.action === 'restore') {
      const selected = (item: QueuedMessage) => !item.dispatching && value.requestedIds?.includes(item.id);
      stored = [...materialize(value.items), ...candidates.flatMap(candidate => candidate.items.filter(selected))];
      candidates = candidates.map(candidate => ({ ...candidate, items: candidate.items.filter(item => !selected(item)) }));
    }
    return { items: stored, candidates };
  });
});

it('vetoes frame recovery until the live queue and its attachment are saved', async () => {
  const original = request.getMockImplementation()!;
  let release: (() => void) | undefined;
  request.mockImplementation(async value => {
    if (value.action === 'putAttachment') await new Promise<void>(resolve => { release = resolve; });
    return original(value);
  });
  const execute = vi.fn(() => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({ isLoading: true, onExecute: execute, recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('keep', [file]));
  await waitFor(() => expect(release).toBeDefined());
  expect(captureRecoveryAttachments()).toBeNull();
  await act(async () => release?.());
  await waitFor(() => expect(captureRecoveryAttachments()).not.toBeNull());
  expect(stored[0]).toMatchObject({ content: 'keep', attachments: [file] });
  expect(execute).not.toHaveBeenCalled();
});

it('protects the saved head even if a later attachment prevents every subsequent snapshot', async () => {
  const original = request.getMockImplementation()!;
  request.mockImplementation(async value => {
    if (value.action === 'putAttachment') throw new Error('QUEUE_QUOTA_EXCEEDED');
    return original(value);
  });
  const execute = vi.fn(() => 'started' as const);
  const page = renderHook(({ loading }) => useMessageQueue({ isLoading: loading, onExecute: execute, recoveryScope: scope }),
    { initialProps: { loading: true } });
  await waitFor(() => expect(page.result.current.recovery.status).toBe('saved'));
  act(() => page.result.current.enqueue('first'));
  await waitFor(() => expect(stored).toHaveLength(1));
  act(() => page.result.current.enqueue('too big', [file]));
  await waitFor(() => expect(page.result.current.recovery.status).toBe('error'));
  expect(captureRecoveryAttachments()).toBeNull();
  page.rerender({ loading: false });
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
  await waitFor(() => expect(page.result.current.recovery.status).toBe('error'));
  expect(page.result.current.queue.map(item => item.content)).toEqual(['too big']);
  page.unmount();
  candidates = [{ owner: 'closed', revision: 3, items: structuredClone(stored) }];
  const next = renderHook(() => useMessageQueue({ isLoading: false, onExecute: execute, recoveryScope: scope }));
  await waitFor(() => expect(next.result.current.recovery.candidates[0]?.items[0]).toMatchObject({
    content: 'first', dispatching: true,
  }));
  await act(async () => next.result.current.recovery.restore());
  expect(next.result.current.queue).toEqual([]);
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['restore', 'discard'] as const)('releases ordinary saves and dispatch after a rejected %s', async action => {
  const execute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ loading }) => useMessageQueue({
    isLoading: loading, onExecute: execute, recoveryScope: scope,
  }), { initialProps: { loading: true } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  request.mockRejectedValueOnce(new Error('QUEUE_QUOTA_EXCEEDED'));
  act(() => result.current.recovery[action]());
  await waitFor(() => expect(result.current.recovery.status).toBe('error'));
  act(() => result.current.enqueue('new work'));
  await waitFor(() => expect(stored[0]?.content).toBe('new work'));
  rerender({ loading: false });
  await waitFor(() => expect(execute).toHaveBeenCalledExactlyOnceWith('new work', undefined, {}));
});

it.each([true, false])('reconciles a committed restore before saving after a refused switch (live row: %s)', async live => {
  const original = request.getMockImplementation()!;
  let finishRestore: (() => void) | undefined;
  request.mockImplementation(async value => {
    const reply = await original(value);
    if (value.action === 'restore') await new Promise<void>(resolve => { finishRestore = resolve; });
    return reply;
  });
  const execute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ loading, transitioning }) => useMessageQueue({
    isLoading: loading, onExecute: execute, recoveryScope: { ...scope, transitioning },
  }), { initialProps: { loading: true, transitioning: false } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  if (live) act(() => result.current.enqueue('current'));
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(finishRestore).toBeDefined());
  const mergedIds = stored.map(item => item.id);
  expect(mergedIds).toHaveLength(live ? 3 : 2);
  rerender({ loading: true, transitioning: true });
  await act(async () => finishRestore?.());
  rerender({ loading: false, transitioning: false });
  await waitFor(() => expect(result.current.queue.map(item => item.id)).toEqual(mergedIds));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  expect(stored.map(item => item.id)).toEqual(mergedIds);
  expect(result.current.recovery.paused).toBe(true);
  expect(execute).not.toHaveBeenCalled();
});

it.each(['putAttachment', 'write', 'bind'])('sends the attachment and later text in order when %s keeps failing', async failure => {
  const original = request.getMockImplementation()!;
  request.mockImplementation(async value => {
    if (value.action === failure) throw new Error(failure === 'putAttachment' ? 'QUEUE_QUOTA_EXCEEDED' : 'QUEUE_BACKUP_FAILED');
    return original(value);
  });
  const execute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ isLoading }) => useMessageQueue({ isLoading, onExecute: execute, recoveryScope: scope }),
    { initialProps: { isLoading: true } });
  await waitFor(() => expect(result.current.recovery.status).toBe(failure === 'bind' ? 'error' : 'saved'));
  act(() => {
    result.current.enqueue('large file', [file]);
    result.current.enqueue('later text');
  });
  await waitFor(() => expect(result.current.recovery.status).toBe('error'));
  expect(result.current.recovery.paused).toBe(false);
  expect(execute).not.toHaveBeenCalled();
  rerender({ isLoading: false });
  await waitFor(() => expect(execute).toHaveBeenCalledExactlyOnceWith('large file', [file], {}));
  expect(result.current.queue.map(item => item.content)).toEqual(['later text']);
  rerender({ isLoading: true });
  rerender({ isLoading: false });
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  expect(execute).toHaveBeenLastCalledWith('later text', undefined, {});
  expect(result.current.queue).toEqual([]);
});

it('sends ordinary work after a subsequent backup succeeds', async () => {
  const execute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ isLoading }) => useMessageQueue({ isLoading, onExecute: execute, recoveryScope: scope }),
    { initialProps: { isLoading: true } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  request.mockRejectedValueOnce(new Error('QUEUE_BACKUP_FAILED'));
  act(() => result.current.enqueue('first'));
  await waitFor(() => expect(result.current.recovery.status).toBe('error'));
  act(() => result.current.enqueue('second'));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  rerender({ isLoading: false });
  await waitFor(() => expect(execute).toHaveBeenCalledExactlyOnceWith('first', undefined, {}));
});

it('requests a fresh owner on retry after a stale write', async () => {
  const { result } = renderHook(() => useMessageQueue({ isLoading: true, onExecute: () => 'started', recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  request.mockRejectedValueOnce(new Error('STALE_BINDING'));
  act(() => result.current.enqueue('keep me'));
  await waitFor(() => expect(result.current.recovery.status).toBe('error'));
  request.mockResolvedValueOnce({ owner: 'replacement' });
  act(() => result.current.recovery.retry());
  await waitFor(() => expect(stored[0]?.content).toBe('keep me'));
  expect(request.mock.calls[2][0]).toMatchObject({ action: 'bind', owner: undefined });
  expect(request.mock.calls[3][0]).toMatchObject({ action: 'write', owner: 'replacement' });
});

it('requires confirmation for restored tasks even if their backup fails', async () => {
  const execute = vi.fn(() => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({ isLoading: false, onExecute: execute, recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  const original = request.getMockImplementation()!;
  request.mockImplementation(async value => {
    if (value.action === 'write') throw new Error('QUEUE_BACKUP_FAILED');
    return original(value);
  });
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(result.current.recovery.status).toBe('error'));
  expect(result.current.recovery.paused).toBe(true);
  expect(execute).not.toHaveBeenCalled();
  act(() => result.current.recovery.resume());
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
  expect(result.current.recovery.candidates[0].items[0].id).toBe('uncertain');
});

it('keeps file offsets aligned when restored quote tokens change length', async () => {
  const token = makeQuoteToken('long-original-id');
  const draft = '📄 @before.ts ' + token + ' @app.ts ' + token;
  candidates[0].items = [{
    id: 'chips', content: 'expanded review', draftContent: draft,
    quotes: { 'long-original-id': 'original' }, queuedAt: 1,
    draftFileSpans: ['before.ts', 'app.ts'].map(displayPath => ({
      offset: draft.indexOf('@' + displayPath), displayPath, absolutePath: '/one/' + displayPath,
    })),
  }];
  const { result } = renderHook(() => useMessageQueue({ isLoading: true, onExecute: () => 'started', recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.candidates).toHaveLength(1));
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(result.current.queue).toHaveLength(1));
  const item = result.current.queue[0];
  expect(item.draftContent).not.toContain(token);
  expect(item.draftContent).toBe(draft.replaceAll(token, makeQuoteToken(Object.keys(item.quotes!)[0])));
  expect(item.draftFileSpans?.map(span => span.offset)).toEqual([
    draft.indexOf('@before.ts'), item.draftContent!.indexOf('@app.ts'),
  ]);
});

it('preserves mixed payloads, appends old tasks by ID, and waits for explicit resume', async () => {
  const execute = vi.fn((_content: string) => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({ isLoading: true, onExecute: execute, recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.candidates).toHaveLength(1));
  act(() => { result.current.enqueue('same text'); });
  await waitFor(() => expect(stored).toHaveLength(1));
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(result.current.queue).toHaveLength(3));
  expect(result.current.queue.map(item => item.content)).toEqual(['same text', expect.stringContaining('@a.ts#L1-L2'), 'same text']);
  expect(result.current.queue[1].attachments).toEqual([file]);
  expect(result.current.queue[1].fileReferences).toEqual({ 'a.ts#L1-L2': '/project/a.ts' });
  expect(Object.values(result.current.queue[1].quotes!)).toEqual(['quoted source']);
  expect(result.current.recovery.paused).toBe(true);
  expect(execute).not.toHaveBeenCalled();
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(result.current.recovery.busy).toBe(false));
  expect(result.current.queue).toHaveLength(3);
  expect(result.current.recovery.candidates[0].items[0].id).toBe('uncertain');
});

it('keeps restored work paused when a refused switch rebinds the same session', async () => {
  const execute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ transitioning }) => useMessageQueue({
    isLoading: transitioning, onExecute: execute, recoveryScope: { ...scope, transitioning },
  }), { initialProps: { transitioning: false } });
  await waitFor(() => expect(result.current.recovery.candidates).toHaveLength(1));
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(result.current.queue).toHaveLength(2));
  expect(result.current.recovery.paused).toBe(true);

  rerender({ transitioning: true });
  rerender({ transitioning: false });
  await waitFor(() => expect(request.mock.calls.filter(([request]) => request.action === 'bind')).toHaveLength(2));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  expect(result.current.recovery.paused).toBe(true);
  expect(execute).not.toHaveBeenCalled();

  act(() => result.current.recovery.resume());
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
  expect(execute).toHaveBeenCalledWith(expect.stringContaining('@a.ts#L1-L2'), [file], { 'a.ts#L1-L2': '/project/a.ts' });
});

it.each(['edit', 'remove'] as const)('releases the pause when the last restored task is removed by %s', async method => {
  candidates[0].items = [candidates[0].items[1]];
  const execute = vi.fn(() => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({ isLoading: false, onExecute: execute, recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.candidates).toHaveLength(1));
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(result.current.recovery.paused).toBe(true));
  act(() => {
    const id = result.current.queue[0].id;
    if (method === 'edit') expect(result.current.dequeueForEdit(id)?.id).toBe(id);
    else result.current.dequeue(id);
  });
  expect(result.current.recovery.paused).toBe(false);
  expect(result.current.shouldEnqueue()).toBe(false);
  expect(execute).not.toHaveBeenCalled();
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
});

it('persists the dispatch marker before execution and only drains one model turn', async () => {
  const execute = vi.fn(() => {
    expect(stored[0].dispatching).toBe(true);
    return 'started' as const;
  });
  const { result, rerender } = renderHook(({ loading }) => useMessageQueue({ isLoading: loading, onExecute: execute,
    recoveryScope: scope }), { initialProps: { loading: true } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => { result.current.enqueue('first'); result.current.enqueue('second'); });
  rerender({ loading: false });
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
  await waitFor(() => expect(stored.map(item => item.content)).toEqual(['second']));
});

it('does not send an item edited away while its dispatch marker is being written', async () => {
  let finishMarker: (() => void) | undefined;
  const original = request.getMockImplementation()!;
  request.mockImplementation(async value => {
    if (value.action === 'markDispatch') {
      await new Promise<void>(resolve => { finishMarker = resolve; });
    }
    return original(value);
  });
  const execute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ loading }) => useMessageQueue({ isLoading: loading, onExecute: execute,
    recoveryScope: scope }), { initialProps: { loading: true } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('edit before dispatch'));
  rerender({ loading: false });
  await waitFor(() => expect(finishMarker).toBeDefined());
  act(() => result.current.dequeueForEdit(result.current.queue[0].id));
  await act(async () => { finishMarker?.(); });
  expect(execute).not.toHaveBeenCalled();
  await waitFor(() => expect(stored).toEqual([]));
});

it('does not let a stalled upload rewrite the queue after dispatch overtakes it', async () => {
  const original = request.getMockImplementation()!;
  let finishUpload: (() => void) | undefined;
  request.mockImplementation(async value => {
    if (value.action === 'putAttachment' && !finishUpload) {
      await new Promise<void>(resolve => { finishUpload = resolve; });
    }
    return original(value);
  });
  const execute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ loading }) => useMessageQueue({
    isLoading: loading, onExecute: execute, recoveryScope: scope,
  }), { initialProps: { loading: true } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('first'));
  await waitFor(() => expect(stored).toHaveLength(1));
  act(() => result.current.enqueue('waiting for upload', [file]));
  await waitFor(() => expect(finishUpload).toBeDefined());
  vi.useFakeTimers();
  try {
    rerender({ loading: false });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(execute).toHaveBeenCalledExactlyOnceWith('first', undefined, {});
    expect(stored.map(item => item.content)).toEqual(['waiting for upload']);
    await act(async () => finishUpload?.());
    expect(stored.map(item => item.content)).toEqual(['waiting for upload']);
    expect(result.current.recovery.status).toBe('saved');
  } finally {
    vi.useRealTimers();
  }
});

it('resynchronizes after a lost restore reply without overwriting the host merge', async () => {
  const original = request.getMockImplementation()!;
  request.mockImplementation(async value => {
    const reply = await original(value);
    if (value.action === 'restore') throw new Error('QUEUE_RESTORE_UNCONFIRMED');
    return reply;
  });
  const { result } = renderHook(() => useMessageQueue({ isLoading: true, onExecute: () => 'started', recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.candidates).toHaveLength(1));
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(result.current.recovery.status).toBe('error'));
  expect(stored).toHaveLength(2);
  request.mockRejectedValueOnce(new Error('QUEUE_BACKUP_TIMEOUT'));
  await act(async () => result.current.recovery.retry());
  expect(result.current.recovery.unconfirmed).toBe(true);
  act(() => result.current.enqueue('new work while offline'));
  expect(stored).toHaveLength(2);
  act(() => result.current.recovery.retry());
  await waitFor(() => expect(result.current.queue).toHaveLength(3));
  expect(result.current.queue[0].content).toBe('new work while offline');
  expect(result.current.recovery.unconfirmed).toBe(false);
  expect(result.current.recovery.paused).toBe(true);
});

it('never invokes the old executor after a scope change overtakes disk I/O', async () => {
  let marker: ((reply: QueueRecoveryReply) => void) | undefined;
  const original = request.getMockImplementation()!;
  request.mockImplementation(value => value.action === 'markDispatch'
    ? new Promise(resolve => { marker = resolve; }) : original(value));
  const execute = vi.fn(() => 'started' as const);
  const { result, rerender } = renderHook(({ loading, transitioning }) => useMessageQueue({ isLoading: loading,
    onExecute: execute, recoveryScope: { ...scope, transitioning } }), { initialProps: { loading: true, transitioning: false } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('old chat'));
  rerender({ loading: false, transitioning: false });
  await waitFor(() => expect(marker).toBeDefined());
  rerender({ loading: true, transitioning: true });
  act(() => result.current.clearQueue());
  await act(async () => marker?.({}));
  expect(execute).not.toHaveBeenCalled();
});

it('backs up work added while the preceding dispatch result is awaiting its reply', async () => {
  const original = request.getMockImplementation()!;
  let resultReply: (() => void) | undefined;
  let accepted = false;
  request.mockImplementation(async value => {
    const reply = await original(value);
    if (value.action === 'write' && accepted && value.items?.length === 0 && !resultReply) {
      await new Promise<void>(resolve => { resultReply = resolve; });
    }
    return reply;
  });
  const execute = vi.fn(() => { accepted = true; return 'started' as const; });
  const { result, rerender } = renderHook(({ loading }) => useMessageQueue({ isLoading: loading,
    onExecute: execute, recoveryScope: scope }), { initialProps: { loading: true } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('first turn'));
  rerender({ loading: false });
  await waitFor(() => expect(resultReply).toBeDefined());
  rerender({ loading: true });
  act(() => result.current.enqueue('typed during result acknowledgement'));
  expect(result.current.recovery.status).toBe('saving');
  await act(async () => { resultReply?.(); });
  await waitFor(() => expect(stored.map(item => item.content)).toEqual(['typed during result acknowledgement']));
  expect(execute).toHaveBeenCalledOnce();
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
});

it('keeps newly submitted work behind a queue head waiting for its durable dispatch marker', async () => {
  const original = request.getMockImplementation()!;
  let markerReply: (() => void) | undefined;
  let heldFirstMarker = false;
  request.mockImplementation(async value => {
    if (value.action === 'markDispatch' && !heldFirstMarker) {
      heldFirstMarker = true;
      await new Promise<void>(resolve => { markerReply = resolve; });
    }
    return original(value);
  });
  const execute = vi.fn((_content: string) => 'started' as const);
  const { result, rerender } = renderHook(({ loading }) => useMessageQueue({ isLoading: loading,
    onExecute: execute, recoveryScope: scope }), { initialProps: { loading: true } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('older task'));
  rerender({ loading: false });
  await waitFor(() => expect(markerReply).toBeDefined());
  act(() => {
    if (result.current.shouldEnqueue()) result.current.enqueue('newer submission');
    else execute('newer submission');
  });
  expect(execute).not.toHaveBeenCalled();
  await act(async () => { markerReply?.(); });
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
  expect(execute.mock.calls[0][0]).toBe('older task');
  await waitFor(() => expect(stored.map(item => item.content)).toEqual(['newer submission']));
  rerender({ loading: true });
  rerender({ loading: false });
  await waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
  expect(execute.mock.calls[1][0]).toBe('newer submission');
});

it('releases a failed old restore without blocking backup or pausing a replacement chat', async () => {
  const savedBySession = new Map<string, QueuedMessage[]>();
  let rejectOldRestore: ((error: Error) => void) | undefined;
  request.mockImplementation(async value => {
    if (value.action === 'bind') return { owner: `owner-${value.sessionId}`, candidates: value.sessionId === scope.sessionId ? candidates : [] };
    if (value.action === 'restore') {
      return new Promise<QueueRecoveryReply>((_resolve, reject) => { rejectOldRestore = reject; });
    }
    if (value.action === 'write') savedBySession.set(value.sessionId!, structuredClone(value.items) as QueuedMessage[]);
    return { candidates: [] };
  });
  const { result, rerender } = renderHook(({ sessionId, transitioning }) => useMessageQueue({ isLoading: true,
    onExecute: () => 'started', recoveryScope: { ...scope, sessionId, transitioning } }),
  { initialProps: { sessionId: scope.sessionId, transitioning: false } });
  await waitFor(() => expect(result.current.recovery.candidates).toHaveLength(1));
  act(() => result.current.recovery.restore());
  await waitFor(() => expect(rejectOldRestore).toBeDefined());
  rerender({ sessionId: scope.sessionId, transitioning: true });
  act(() => result.current.clearQueue());
  rerender({ sessionId: 'replacement-thread', transitioning: false });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('replacement task'));
  await waitFor(() => expect(savedBySession.get('replacement-thread')?.[0].content).toBe('replacement task'));
  await act(async () => { rejectOldRestore?.(new Error('old page retired')); });
  expect(result.current.recovery.paused).toBe(false);
  expect(result.current.recovery.busy).toBe(false);
  act(() => result.current.enqueue('replacement follow-up'));
  await waitFor(() => expect(savedBySession.get('replacement-thread')?.map(item => item.content))
    .toEqual(['replacement task', 'replacement follow-up']));
});

it('reports saving until the newest queued snapshot has been acknowledged', async () => {
  const original = request.getMockImplementation()!;
  const replies: (() => void)[] = [];
  request.mockImplementation(async value => {
    if (value.action === 'write') await new Promise<void>(resolve => { replies.push(resolve); });
    return original(value);
  });
  const { result } = renderHook(() => useMessageQueue({ isLoading: true, onExecute: () => 'started', recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('first snapshot'));
  await waitFor(() => expect(replies).toHaveLength(1));
  act(() => result.current.enqueue('second snapshot'));
  await act(async () => replies[0]());
  await waitFor(() => expect(replies).toHaveLength(2));
  expect(stored).toHaveLength(1);
  expect(result.current.recovery.status).toBe('saving');
  await act(async () => replies[1]());
  await waitFor(() => expect(stored).toHaveLength(2));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
});

it('does not let an old dispatch-result reply pause or unlock a replacement chat', async () => {
  const original = request.getMockImplementation()!;
  let oldResultReply: (() => void) | undefined;
  let started = false;
  const savedBySession = new Map<string, QueuedMessage[]>();
  request.mockImplementation(async value => {
    if (value.action === 'bind') return { owner: `owner-${value.sessionId}`, candidates: [] };
    if (value.action === 'write') savedBySession.set(value.sessionId!, structuredClone(value.items) as QueuedMessage[]);
    if (value.action === 'write' && value.sessionId === scope.sessionId && started && value.items?.length === 0 && !oldResultReply) {
      await new Promise<void>(resolve => { oldResultReply = resolve; });
    }
    return original(value);
  });
  const execute = vi.fn(() => { started = true; return 'started' as const; });
  const { result, rerender } = renderHook(({ sessionId, loading, transitioning }) => useMessageQueue({ isLoading: loading,
    onExecute: execute, recoveryScope: { ...scope, sessionId, transitioning } }),
  { initialProps: { sessionId: scope.sessionId, loading: true, transitioning: false } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('old chat work'));
  rerender({ sessionId: scope.sessionId, loading: false, transitioning: false });
  await waitFor(() => expect(oldResultReply).toBeDefined());
  rerender({ sessionId: scope.sessionId, loading: true, transitioning: true });
  act(() => result.current.clearQueue());
  rerender({ sessionId: 'replacement-thread', loading: true, transitioning: false });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('replacement work'));
  await waitFor(() => expect(savedBySession.get('replacement-thread')?.[0].content).toBe('replacement work'));
  await act(async () => { oldResultReply?.(); });
  expect(result.current.recovery.paused).toBe(false);
  expect(result.current.queue.map(item => item.content)).toEqual(['replacement work']);
});

it('preserves uploaded image bytes while reordering and removing tasks that share the image', async () => {
  const { result } = renderHook(() => useMessageQueue({ isLoading: true, onExecute: () => 'started', recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  let first = '';
  let second = '';
  act(() => { first = result.current.enqueue('first image task', [file]); });
  await waitFor(() => expect(stored[0]?.attachments).toEqual([file]));
  act(() => { second = result.current.enqueue('second image task', [file]); });
  await waitFor(() => expect(stored).toHaveLength(2));
  const uploadsBeforeReorder = request.mock.calls.filter(([value]) => value.action === 'putAttachment').length;
  act(() => result.current.reorder([second, first]));
  await waitFor(() => expect(stored.map(item => item.id)).toEqual([second, first]));
  act(() => result.current.dequeue(first));
  await waitFor(() => expect(stored).toHaveLength(1));
  expect(stored[0].attachments).toEqual([file]);
  expect(request.mock.calls.filter(([value]) => value.action === 'putAttachment')).toHaveLength(uploadsBeforeReorder);
});

it('uploads an edited attachment again after its last saved reference is removed', async () => {
  const original = request.getMockImplementation()!;
  request.mockImplementation(async value => {
    const reply = await original(value);
    if (value.action === 'write' && stored.length === 0) blobs.clear();
    return reply;
  });
  const { result } = renderHook(() => useMessageQueue({ isLoading: true, onExecute: () => 'started', recoveryScope: scope }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  let id = '';
  act(() => { id = result.current.enqueue('before edit', [file]); });
  await waitFor(() => expect(stored[0]?.attachments).toEqual([file]));

  let draft: QueuedMessage | undefined;
  act(() => { draft = result.current.dequeueForEdit(id); });
  await waitFor(() => expect(blobs.size).toBe(0));
  act(() => result.current.enqueue('after edit', draft?.attachments));
  await waitFor(() => expect(stored[0]).toMatchObject({ content: 'after edit', attachments: [file] }));
  expect(request.mock.calls.filter(([value]) => value.action === 'putAttachment')).toHaveLength(2);
  expect(result.current.recovery.status).toBe('saved');
});

it('ignores a late ordinary backup failure after another conversation has taken ownership', async () => {
  const original = request.getMockImplementation()!;
  let oldBackupReply: (() => void) | undefined;
  request.mockImplementation(async value => {
    if (value.action === 'bind') return { owner: `owner-${value.sessionId}`, candidates: [] };
    if (value.action === 'write' && value.sessionId === scope.sessionId && !oldBackupReply) {
      await new Promise<void>(resolve => { oldBackupReply = resolve; });
    }
    return original(value);
  });
  const { result, rerender } = renderHook(({ sessionId, transitioning }) => useMessageQueue({ isLoading: true,
    onExecute: () => 'started', recoveryScope: { ...scope, sessionId, transitioning } }),
  { initialProps: { sessionId: scope.sessionId, transitioning: false } });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('old saved work'));
  await waitFor(() => expect(oldBackupReply).toBeDefined());
  rerender({ sessionId: scope.sessionId, transitioning: true });
  act(() => result.current.clearQueue());
  rerender({ sessionId: 'replacement-thread', transitioning: false });
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('new saved work'));
  await waitFor(() => expect(stored[0]?.content).toBe('new saved work'));
  await act(async () => { oldBackupReply?.(); });
  expect(result.current.recovery.paused).toBe(false);
  expect(result.current.queue[0].content).toBe('new saved work');
});

it('rebinds without the provisional owner after the host rejects it for a replacement session', async () => {
  request.mockImplementation(async value => {
    if (value.action === 'bind') {
      if (value.sessionId === null) return { owner: 'provisional-owner', revision: 0, candidates: [] };
      if (value.owner === 'provisional-owner') throw new Error('STALE_BINDING');
      return { owner: 'history-owner', revision: 0, candidates: [] };
    }
    if (value.action === 'write') stored = materialize(value.items);
    return { candidates: [] };
  });
  const { result, rerender } = renderHook(({ sessionId, transitioning }: { sessionId: string | null; transitioning: boolean }) =>
    useMessageQueue({ isLoading: true, onExecute: () => 'started', recoveryScope: { ...scope, sessionId, transitioning } }),
  { initialProps: { sessionId: null as string | null, transitioning: false } });
  act(() => result.current.enqueue('provisional conversation work'));
  await waitFor(() => expect(request.mock.calls.some(([value]) => value.action === 'write' && value.owner === 'provisional-owner')).toBe(true));
  rerender({ sessionId: null, transitioning: true });
  act(() => result.current.clearQueue());
  rerender({ sessionId: 'history-thread', transitioning: false });
  await waitFor(() => expect(result.current.recovery.status).toBe('error'));
  expect(request.mock.calls.filter(([value]) => value.action === 'bind' && value.sessionId === 'history-thread')
    .map(([value]) => value.owner)).toEqual(['provisional-owner']);
  act(() => result.current.recovery.retry());
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  expect(request.mock.calls.filter(([value]) => value.action === 'bind' && value.sessionId === 'history-thread')
    .map(([value]) => value.owner)).toEqual(['provisional-owner', undefined]);
  act(() => result.current.enqueue('new work for the history thread'));
  await waitFor(() => expect(stored[0]?.content).toBe('new work for the history thread'));
  expect(request.mock.calls.some(([value]) => value.action === 'write' && value.owner === 'history-owner')).toBe(true);
});

it.each(['steering', 'steered-unconfirmed', 'steered-failed'] as const)(
  'round-trips a %s row with its status so reopening never sends it again', async status => {
    const { result, unmount } = renderHook(() => useMessageQueue({
      isLoading: true, onExecute: () => 'started', recoveryScope: scope,
    }));
    await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
    let id = '';
    act(() => {
      id = result.current.enqueue('follow-up');
      result.current.markSteering(id);
      if (status === 'steered-unconfirmed') result.current.markSteeredUnconfirmed(id);
      if (status === 'steered-failed') result.current.markSteeredFailed(id, 'turn_failed');
    });
    await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
    // The backup keeps the delivery state: reopening must not turn a settled
    // steer into a fresh queued message that auto-sends again.
    await waitFor(() => expect(stored[0]).toMatchObject({
      content: 'follow-up', status, dispatching: true,
    }));
    if (status === 'steered-failed') expect(stored[0].steerReason).toBe('turn_failed');
    const backup = structuredClone(stored);
    // A row that leaves the queue leaves the backup too.
    act(() => result.current.removeSteeredRow(id));
    await waitFor(() => expect(stored).toEqual([]));
    unmount();

    const execute = vi.fn(() => 'started' as const);
    stored = structuredClone(backup);
    candidates = [{ owner: 'closed', revision: 2, items: backup }];
    const next = renderHook(() => useMessageQueue({
      isLoading: false, onExecute: execute, recoveryScope: scope,
    }));
    await waitFor(() => expect(next.result.current.recovery.candidates[0]?.items[0]).toMatchObject({ id, status }));
    // A settled row never comes back through ordinary bulk recovery.
    await act(async () => next.result.current.recovery.restore());
    expect(next.result.current.queue.find(row => row.id === id)).toBeUndefined();
    // ONE explicit retry (opinion 5): the confirmed Requeue behind its dialog
    // returns the row as a plain queued message directly — no second click to
    // clear the review marker — and the paused restore never auto-sends it.
    await act(async () => next.result.current.recovery.restore('closed', id));
    const retried = next.result.current.queue.find(row => row.id === id);
    expect(retried).toBeTruthy();
    expect(retried!.status).toBeUndefined();
    expect(retried!.steerReason).toBeUndefined();
    expect(retried!.dispatching).toBeUndefined();
    expect(next.result.current.recovery.paused).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  },
);

/**
 * A cold-restart host holds exactly the saved rows; retryItem and restore
 * consume the selected row from the candidate owner into the live page, and
 * discard removes it — same ownership rules as the real QueueRecoveryHandler.
 */
function mockOrphanHost(orphan: QueuedMessage & Record<string, unknown>) {
  let hostItems: QueuedMessage[] = [structuredClone(orphan)];
  request.mockImplementation(async value => {
    if (value.action === 'bind') {
      return { owner: 'active', revision: 0, candidates: [{ owner: 'closed', revision: 1, items: hostItems }] };
    }
    if (value.action === 'putAttachment') {
      const blobHash = `blob-${value.attachment!.data}`;
      blobs.set(blobHash, structuredClone(value.attachment!));
      return { blobHash };
    }
    if (value.action === 'write') stored = materialize(value.items);
    if (value.action === 'retryItem' || value.action === 'restore') {
      const wanted = value.action === 'retryItem' ? value.itemId : value.requestedIds?.[0];
      const picked = hostItems.filter(item => item.id === wanted);
      hostItems = hostItems.filter(item => item.id !== wanted);
      return { items: [...materialize(value.items), ...structuredClone(picked)],
        candidates: [{ owner: 'closed', revision: 1, items: hostItems }] };
    }
    if (value.action === 'discard') {
      if (value.itemId) hostItems = hostItems.filter(item => item.id !== value.itemId);
      else if (value.requestedIds?.length) hostItems = hostItems.filter(item => !value.requestedIds!.includes(item.id));
      else hostItems = [];
      return { items: materialize(value.items), candidates: [{ owner: 'closed', revision: 1, items: hostItems }] };
    }
    return { items: stored, candidates: [{ owner: 'closed', revision: 1, items: hostItems }] };
  });
  return () => hostItems;
}

it.each(['claude', 'codex'] as const)('re-queues an orphan steering row with one explicit retry under %s', async provider => {
  // Opinion 5: after a cold restart the saved steering row is an orphan — the
  // page has no attempt left behind. ONE explicit retry behind its dialog
  // returns it as a plain queued row (attachments kept), and Continue sending
  // dispatches it as an ordinary message.
  const orphan = { id: 'orphan', content: 'steered before restart', queuedAt: 1,
    status: 'steering', dispatching: true, attachments: [file] } as QueuedMessage & Record<string, unknown>;
  mockOrphanHost(orphan);
  const execute = vi.fn(() => 'started' as const);
  // Idle page: only the restore pause may gate dispatch, never a live turn.
  const { result } = renderHook(() => useMessageQueue({
    isLoading: false, onExecute: execute, recoveryScope: { ...scope, provider },
  }));
  await waitFor(() => expect(result.current.recovery.candidates[0]?.items[0]).toMatchObject({ id: 'orphan', status: 'steering' }));

  await act(async () => result.current.recovery.restore('closed', 'orphan'));
  const retried = result.current.queue.find(row => row.id === 'orphan');
  expect(retried).toBeTruthy();
  // One step: no steer outcome, no review marker, nothing lost.
  expect(retried!.status).toBeUndefined();
  expect(retried!.dispatching).toBeUndefined();
  expect(retried!.attachments).toEqual([file]);
  // Restoring pauses the queue, so it still never auto-sends.
  expect(result.current.recovery.paused).toBe(true);
  expect(execute).not.toHaveBeenCalled();

  // Continue sending dispatches it exactly once.
  act(() => result.current.recovery.resume());
  await waitFor(() => expect(execute).toHaveBeenCalledExactlyOnceWith('steered before restart', [file], {}));
});

it.each(['claude', 'codex'])('keeps a committed retry actionable after a lost %s reply', async provider => {
  const orphan = { id: 'orphan', content: 'before restart', queuedAt: 1, status: 'steering' as const,
    steerAttemptId: 'old', dispatching: true, attachments: [file], quotes: { q: 'quote' },
    skills: [{ name: 'check', path: '/one/SKILL.md' }],
    fileTags: ['/one/code.ts', '/two with spaces/code.ts'].map(absolutePath => ({ absolutePath, displayPath: 'code.ts' })) };
  mockOrphanHost(orphan);
  const original = request.getMockImplementation()!;
  request.mockImplementation(async value => {
    if (value.action === 'retryItem') {
      const reply = await original(value);
      stored = reply.items!.map(row => ({ ...row, dispatching: false }));
      throw new Error('QUEUE_RESTORE_UNCONFIRMED');
    }
    return original(value);
  });
  const execute = vi.fn(() => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({ isLoading: false, onExecute: execute,
    recoveryScope: { ...scope, provider } }));
  await waitFor(() => expect(result.current.recovery.candidates).toHaveLength(1));
  await act(async () => result.current.recovery.restore('closed', 'orphan'));
  expect(result.current.recovery.unconfirmed).toBe(true);
  await act(async () => result.current.recovery.retry());
  const row = result.current.queue[0];
  expect(row).toMatchObject({ id: 'orphan', attachments: [file], content: 'before restart' });
  expect(Object.values(row.quotes!)).toEqual(['quote']);
  expect(row.steerAttemptId).toBeUndefined();
  expect(row.status).toBeUndefined();
  expect(result.current.recovery.paused).toBe(true);
  expect(execute).not.toHaveBeenCalled();
  act(() => result.current.recovery.resume());
  await waitFor(() => expect(execute).toHaveBeenCalledExactlyOnceWith('before restart', [file], {},
    expect.objectContaining({ skills: orphan.skills, fileTags: orphan.fileTags })));
});

it('discards an orphan steering row instead of leaving it stranded', async () => {
  const orphan = { id: 'orphan', content: 'steered before restart', queuedAt: 1,
    status: 'steering', dispatching: true } as QueuedMessage & Record<string, unknown>;
  const host = mockOrphanHost(orphan);
  const execute = vi.fn(() => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({
    isLoading: false, onExecute: execute, recoveryScope: scope,
  }));
  await waitFor(() => expect(result.current.recovery.candidates[0]?.items[0]).toMatchObject({ id: 'orphan', status: 'steering' }));

  // Discard the host row (the review entry before restore): gone, never sent.
  await act(async () => result.current.recovery.discard('closed', 'orphan'));
  expect(result.current.queue.find(row => row.id === 'orphan')).toBeUndefined();
  expect(host()).toEqual([]);
  expect(execute).not.toHaveBeenCalled();
});

it('discards a restored orphan row through its live review entry', async () => {
  const orphan = { id: 'orphan', content: 'steered before restart', queuedAt: 1,
    status: 'steering', dispatching: true } as QueuedMessage & Record<string, unknown>;
  mockOrphanHost(orphan);
  const execute = vi.fn(() => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({
    isLoading: true, onExecute: execute, recoveryScope: scope,
  }));
  await waitFor(() => expect(result.current.recovery.candidates[0]?.items[0]).toMatchObject({ id: 'orphan', status: 'steering' }));
  // Explicit retry brings the host row into the live queue.
  await act(async () => result.current.recovery.restore('closed', 'orphan'));
  expect(result.current.queue.find(row => row.id === 'orphan')).toBeTruthy();
  // The live review entry's Remove (owner '' + id) discards the row in place.
  await act(async () => result.current.recovery.discard('', 'orphan'));
  expect(result.current.queue.find(row => row.id === 'orphan')).toBeUndefined();
  expect(execute).not.toHaveBeenCalled();
});

it('keeps a settled row without re-marking it as possibly sent when its pending flag is rebuilt', async () => {
  // A settled row already states what happened. Rebuilding the pending marker
  // must not force it into manual review as if its delivery were unknown.
  candidates = [{ owner: 'closed', revision: 1, items: [
    { id: 'settled', content: 'already sent', queuedAt: 1, status: 'steered-failed', verifyPending: true },
  ] }];
  const execute = vi.fn(() => 'started' as const);
  const { result } = renderHook(() => useMessageQueue({
    isLoading: false, onExecute: execute, recoveryScope: scope,
  }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  expect(result.current.recovery.candidates[0]?.items[0]).toMatchObject({ status: 'steered-failed' });
  expect(result.current.recovery.candidates[0]?.items[0].dispatching).toBeUndefined();

  await act(async () => result.current.recovery.restore());
  expect(result.current.queue.find(row => row.id === 'settled')).toMatchObject({ status: 'steered-failed' });
  expect(execute).not.toHaveBeenCalled();
});

it.each(['folded', 'failed'])('marks a %s steer independently of a later failed upload', async receipt => {
  const original = request.getMockImplementation()!;
  request.mockImplementation(async value => {
    if (value.action === 'putAttachment') throw new Error('QUEUE_QUOTA_EXCEEDED');
    return original(value);
  });
  const { result } = renderHook(() => useMessageQueue({
    isLoading: true, onExecute: () => 'started', recoveryScope: { ...scope, provider: 'claude' },
  }));
  await waitFor(() => expect(result.current.recovery.status).toBe('saved'));
  act(() => result.current.enqueue('steer'));
  await waitFor(() => expect(stored).toHaveLength(1));
  const id = stored[0].id;
  act(() => result.current.enqueue('too large', [file]));
  await waitFor(() => expect(result.current.recovery.status).toBe('error'));
  await act(async () => {
    result.current.markSteering(id);
    if (receipt === 'folded') result.current.removeSteeredRow(id);
    else result.current.markSteeredFailed(id);
  });
  expect(stored).toMatchObject([{ id, dispatching: true }]);
});

it('keeps a sent row out of mixed bulk recovery if both disk writes failed', async () => {
  candidates = [];
  const execute = vi.fn(() => 'started' as const);
  const first = renderHook(({ loading }) => useMessageQueue({
    isLoading: loading, onExecute: execute, recoveryScope: scope,
  }), { initialProps: { loading: true } });
  await waitFor(() => expect(first.result.current.recovery.status).toBe('saved'));
  act(() => {
    first.result.current.enqueue('same text');
    first.result.current.enqueue('same text');
  });
  await waitFor(() => expect(stored).toHaveLength(2));
  const [sent, pending] = structuredClone(stored);
  const original = request.getMockImplementation()!;
  request.mockRejectedValue(new Error('QUEUE_STORAGE_FAILED'));
  first.rerender({ loading: false });
  await waitFor(() => expect(execute).toHaveBeenCalledOnce());
  await waitFor(() => expect(first.result.current.recovery.status).toBe('error'));
  first.unmount();
  candidates = [{ owner: 'closed', revision: 2, items: [sent, pending] }];
  request.mockImplementation(original);
  const next = renderHook(() => useMessageQueue({ isLoading: false, onExecute: execute, recoveryScope: scope }));
  await waitFor(() => expect(next.result.current.recovery.candidates).toHaveLength(1));
  expect(next.result.current.recovery.candidates[0].items[0]).toMatchObject({ id: sent.id, dispatching: true });
  await act(async () => next.result.current.recovery.restore());
  expect(request.mock.calls.find(([r]) => r.action === 'restore')?.[0]).toMatchObject({ requestedIds: [pending.id] });
  expect(next.result.current.queue.map(row => row.id)).toEqual([pending.id]);
  expect(next.result.current.recovery.candidates[0].items).toMatchObject([{ id: sent.id, dispatching: true }]);
  expect(execute).toHaveBeenCalledOnce();
});

it('requires individual review after the page loses its pending ID records', async () => {
  candidates = [];
  const execute = vi.fn(() => 'started' as const);
  const first = renderHook(() => useMessageQueue({ isLoading: true, onExecute: execute, recoveryScope: scope }));
  await waitFor(() => expect(first.result.current.recovery.status).toBe('saved'));
  act(() => first.result.current.enqueue('check history'));
  await waitFor(() => expect(stored).toHaveLength(1));
  first.unmount();
  candidates = [{ owner: 'closed', revision: 1, items: structuredClone(stored) }];
  localStorage.clear();
  const next = renderHook(() => useMessageQueue({ isLoading: false, onExecute: execute, recoveryScope: scope }));
  await waitFor(() => expect(next.result.current.recovery.candidates[0]?.items[0].dispatching).toBe(true));
  await act(async () => next.result.current.recovery.restore());
  expect(request.mock.calls.some(([r]) => r.action === 'restore')).toBe(false);
  expect(execute).not.toHaveBeenCalled();
  expect(stored).toHaveLength(1);
});
