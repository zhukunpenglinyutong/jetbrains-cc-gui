import { act, renderHook } from '@testing-library/react';
import { useRef, type RefObject } from 'react';
import { useFileChangesManagement } from './useFileChangesManagement.js';
import { useFileChanges } from './useFileChanges';
import type { ClaudeContentBlock, ClaudeMessage, FileChangeSummary, ToolInput, ToolResultBlock } from '../types';
import type { SubagentHistoryResponse } from '../types/subagent';
import { advanceTranscriptIdentity, getTranscriptIdentity, noteTranscriptSessionId } from '../utils/sessionTransitionState';

function makeMessages(count: number): ClaudeMessage[] {
  return Array.from({ length: count }, () => ({ raw: { role: 'assistant', content: [] } }) as unknown as ClaudeMessage);
}

function makeOptions(messages: ClaudeMessage[], sessionId: string | null) {
  const currentSessionIdRef: RefObject<string | null> = { current: sessionId };
  return {
    currentSessionId: sessionId,
    currentSessionIdRef,
    messages,
    getContentBlocks: () => [],
    findToolResult: () => null,
  };
}

function readStored(sessionId: string): string[] | null {
  const raw = localStorage.getItem(`confirmed-edits-${sessionId}`);
  return raw ? JSON.parse(raw) : null;
}

describe('useFileChangesManagement > confirmEdits (Keep All)', () => {
  afterEach(() => {
    localStorage.clear();
  });

  it('acknowledges operations and persists them for the session', () => {
    const { result } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-1'),
    });

    act(() => {
      result.current.confirmEdits(['op-a', 'op-b']);
    });

    expect([...result.current.confirmedEditKeys].sort()).toEqual(['op-a', 'op-b']);
    expect(readStored('session-1')?.slice().sort()).toEqual(['op-a', 'op-b']);
  });

  it('accumulates across calls without duplicating', () => {
    const { result } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-1'),
    });

    act(() => {
      result.current.confirmEdits(['op-a']);
    });
    act(() => {
      result.current.confirmEdits(['op-a', 'op-b']);
    });

    expect([...result.current.confirmedEditKeys].sort()).toEqual(['op-a', 'op-b']);
    expect(readStored('session-1')?.slice().sort()).toEqual(['op-a', 'op-b']);
  });

  // The reported regression, end to end: Keep All in one session, start a new
  // session, then reopen the first one from history — nothing kept may return.
  it('restores the acknowledgements when the session is reopened', () => {
    const { result: first } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-A'),
    });

    act(() => {
      first.current.confirmEdits(['op-a']);
    });

    const { result: other } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-B'),
    });
    expect(other.current.confirmedEditKeys.size).toBe(0);

    const { result: reopened } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-A'),
    });
    expect([...reopened.current.confirmedEditKeys]).toEqual(['op-a']);
  });

  it('clears the acknowledgements when switching to a session that has none', () => {
    const { result, rerender } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-A'),
    });

    act(() => {
      result.current.confirmEdits(['op-a']);
    });
    expect(result.current.confirmedEditKeys.size).toBe(1);

    rerender(makeOptions([], 'session-B'));

    expect(result.current.confirmedEditKeys.size).toBe(0);
  });

  it('clears the persisted per-file marks along with the acknowledgements', () => {
    // A file the user accepted one by one earlier must not come back after Keep
    // All: on the next load it would hide later edits to that same file, and the
    // list would no longer offer a way to undo it.
    localStorage.setItem('processed-files-session-1', '["/proj/x.ts"]');

    const { result } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-1'),
    });
    act(() => {
      result.current.confirmEdits(['op-a']);
    });

    expect(localStorage.getItem('processed-files-session-1')).toBeNull();
    expect(readStored('session-1')).toEqual(['op-a']);
  });

  it('clears the persisted per-file marks even when there is nothing new to acknowledge', () => {
    localStorage.setItem('processed-files-session-1', '["/proj/x.ts"]');

    const { result } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-1'),
    });
    act(() => {
      result.current.confirmEdits([]);
    });

    expect(localStorage.getItem('processed-files-session-1')).toBeNull();
  });

  it('flushes the acknowledgements once the session id arrives', () => {
    act(advanceTranscriptIdentity);
    const messages = makeMessages(2);
    const { result, rerender } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions(messages, null),
    });

    // A brand-new session has no id until the backend reports one.
    act(() => {
      result.current.confirmEdits(['op-a']);
    });
    expect(readStored('session-late')).toBeNull();
    // The in-memory effect is immediate regardless.
    expect(result.current.confirmedEditKeys.size).toBe(1);

    // window.setSessionId updates both the ref and the state; the transcript is
    // left alone, and that is what marks the id as belonging to this session.
    const adopted = makeOptions(messages, 'session-late');
    adopted.currentSessionIdRef.current = 'session-late';
    act(() => { noteTranscriptSessionId('session-late'); rerender(adopted); });

    expect(readStored('session-late')).toEqual(['op-a']);
    expect([...result.current.confirmedEditKeys]).toEqual(['op-a']);
    act(advanceTranscriptIdentity);
  });

  // Switching to another existing session also goes from "no id" to "an id", so
  // a pending acknowledgement must not be flushed onto — and overwrite — that
  // session's own record.
  it('does not flush a pending acknowledgement onto a different session', () => {
    const { result, rerender } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions(makeMessages(2), null),
    });

    act(() => {
      result.current.confirmEdits(['op-a']);
    });

    // The other session already has its own acknowledgements.
    localStorage.setItem('confirmed-edits-session-B', '["op-b"]');
    const switched = makeOptions([], 'session-B');
    switched.currentSessionIdRef.current = 'session-B';
    act(() => { advanceTranscriptIdentity(); rerender(switched); });

    expect(readStored('session-B')).toEqual(['op-b']);
    expect([...result.current.confirmedEditKeys]).toEqual(['op-b']);
  });

  it('keeps anonymous acknowledgements out of a restored transcript batched with its clear', () => {
    const { result, rerender } = renderHook(useFileChangesManagement, { initialProps: makeOptions(makeMessages(2), null) });
    act(() => result.current.confirmEdits(['old-anonymous-edit']));
    act(() => {
      advanceTranscriptIdentity();
      rerender(makeOptions(makeMessages(2), 'restored'));
    });
    expect(readStored('restored')).toBeNull();
    expect(result.current.confirmedEditKeys.size).toBe(0);
  });

  it('persists a delayed anonymous undo under the ID assigned to the same transcript', () => {
    act(advanceTranscriptIdentity);
    const { result, rerender } = renderHook(useFileChangesManagement, { initialProps: makeOptions(makeMessages(2), null) });
    const origin = { sessionId: null, provider: 'claude', transcriptIdentity: getTranscriptIdentity() };
    act(() => { noteTranscriptSessionId('assigned'); rerender(makeOptions(makeMessages(2), 'assigned')); });
    act(() => result.current.handleUndoFile('/one.ts', ['reviewed'], origin));
    expect(readStored('assigned')).toEqual(['reviewed']);
    act(advanceTranscriptIdentity);
  });

  it.each(['claude', 'codex'])('persists a %s receipt when first ID and clear share a React batch', (provider) => {
    act(advanceTranscriptIdentity);
    const options = { ...makeOptions(makeMessages(2), null), currentProvider: provider };
    const { result, rerender } = renderHook(useFileChangesManagement, { initialProps: options });
    const origin = { sessionId: null, provider, transcriptIdentity: getTranscriptIdentity() };
    act(() => {
      result.current.handleUndoFile('/one.ts', ['already-reviewed'], origin);
      noteTranscriptSessionId('assigned-before-clear');
      advanceTranscriptIdentity();
      noteTranscriptSessionId('restored');
      rerender({ ...makeOptions([], 'restored'), currentProvider: provider });
    });

    const prefix = provider === 'codex' ? 'codex-reviewed-edits-' : 'confirmed-edits-';
    expect(localStorage.getItem(`${prefix}assigned-before-clear`)).toBe('["already-reviewed"]');
    expect(localStorage.getItem(`${prefix}restored`)).toBeNull();
    act(advanceTranscriptIdentity);
  });

  it('keeps anonymous reviews with the first assigned session when a rotation overtakes the React commit', () => {
    advanceTranscriptIdentity();
    try {
      const { result, rerender } = renderHook(useFileChangesManagement, { initialProps: makeOptions(makeMessages(2), null) });
      const origin = { sessionId: null, provider: 'claude', transcriptIdentity: getTranscriptIdentity() };
      act(() => result.current.confirmEdits(['keep-before-id']));
      act(() => {
        noteTranscriptSessionId('first');
        noteTranscriptSessionId('rotated');
        rerender(makeOptions(makeMessages(3), 'rotated'));
      });
      act(() => result.current.handleUndoFile('/one.ts', ['delayed-undo'], origin));

      expect(readStored('first')).toEqual(['keep-before-id', 'delayed-undo']);
      expect(readStored('rotated')).toBeNull();
      expect(result.current.confirmedEditKeys.size).toBe(0);
    } finally {
      act(advanceTranscriptIdentity);
    }
  });

  it('persists a late anonymous undo under the session its cleared transcript became', () => {
    act(advanceTranscriptIdentity);
    const { result, rerender } = renderHook(useFileChangesManagement, { initialProps: makeOptions(makeMessages(2), null) });
    const origin = { sessionId: null, provider: 'claude', transcriptIdentity: getTranscriptIdentity() };
    act(() => { noteTranscriptSessionId('became'); rerender(makeOptions(makeMessages(2), 'became')); });
    act(() => { advanceTranscriptIdentity(); rerender(makeOptions([], null)); });
    act(() => result.current.handleUndoFile('/one.ts', ['late-undo'], origin));

    expect(readStored('became')).toEqual(['late-undo']);
    expect(result.current.confirmedEditKeys.size).toBe(0);
  });

  it('ignores an anonymous undo from before a clear even when both sessions lack an ID', () => {
    const { result } = renderHook(useFileChangesManagement, { initialProps: makeOptions(makeMessages(2), null) });
    const origin = { sessionId: null, provider: 'claude', transcriptIdentity: getTranscriptIdentity() };
    act(() => result.current.handleUndoFile('/one.ts', ['already-reviewed'], origin));
    expect([...result.current.confirmedEditKeys]).toEqual(['already-reviewed']);
    act(advanceTranscriptIdentity);
    act(() => result.current.handleUndoFile('/one.ts', ['stale'], origin));
    expect(result.current.confirmedEditKeys.size).toBe(0);
  });

  it('keeps anonymous acknowledgements when normal snapshots advance before ID assignment', () => {
    const previousSequence = window.__minAcceptedUpdateSequence;
    try {
      window.__minAcceptedUpdateSequence = 10;
      const { result, rerender } = renderHook(useFileChangesManagement, { initialProps: makeOptions(makeMessages(2), null) });
      act(() => result.current.confirmEdits(['old-anonymous-edit']));

      window.__minAcceptedUpdateSequence = 11;
      act(() => { noteTranscriptSessionId('assigned'); rerender(makeOptions(makeMessages(2), 'assigned')); });
      expect(readStored('assigned')).toEqual(['old-anonymous-edit']);
    } finally {
      window.__minAcceptedUpdateSequence = previousSequence;
    }
  });

  it('ignores a malformed persisted list', () => {
    localStorage.setItem('confirmed-edits-session-1', '{"not":"a list"}');

    const { result } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-1'),
    });

    expect(result.current.confirmedEditKeys.size).toBe(0);
  });

  it('drops superseded position-based baselines from earlier releases', () => {
    localStorage.setItem('keep-all-base-session-1', '3');
    localStorage.setItem('keep-all-anchor-session-1', '{"aliases":[],"index":0}');

    renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-1'),
    });

    expect(localStorage.getItem('keep-all-base-session-1')).toBeNull();
    expect(localStorage.getItem('keep-all-anchor-session-1')).toBeNull();
  });

  it('never evicts the opened session and drops every legacy baseline', () => {
    localStorage.setItem('confirmed-edits-session-1', JSON.stringify(['op-a']));
    for (let index = 0; index < 60; index += 1) {
      localStorage.setItem(`confirmed-edits-other-${index}`, '[]');
    }
    localStorage.setItem('keep-all-base-other-0', '3');

    const { result } = renderHook((props) => useFileChangesManagement(props), {
      initialProps: makeOptions([], 'session-1'),
    });

    expect([...result.current.confirmedEditKeys]).toEqual(['op-a']);
    expect(localStorage.getItem('keep-all-base-other-0')).toBeNull();
    expect(Object.keys(localStorage).filter(key => key.startsWith('confirmed-edits-'))).toHaveLength(50);
  });
});

describe('Codex review checkpoints', () => {
  afterEach(() => localStorage.clear());

  it.each(['keep', 'undo', 'discard'])('checkpoints legacy edits together with native patches after %s', action => {
    const tool = (id: string, name: string, input: ToolInput): ClaudeMessage => ({
      type: 'assistant', raw: { message: { content: [{ type: 'tool_use', id, name, input }] } },
    });
    const messages = [
      tool('native', 'file_change', { status: 'completed', changes: [{ path: '/native.ts', kind: 'add', diff: '+native' }] }),
      tool('legacy', 'Edit', { file_path: '/legacy.ts', old_string: 'before', new_string: 'after' }),
    ];
    const getContentBlocks = (message: ClaudeMessage): ClaudeContentBlock[] =>
      typeof message.raw === 'object' && Array.isArray(message.raw.message?.content)
        ? message.raw.message.content.filter((block): block is ClaudeContentBlock => block.type !== 'tool_result') : [];
    const findToolResult = (id?: string): ToolResultBlock | null => id?.startsWith('legacy')
      ? { type: 'tool_result', tool_use_id: id, content: 'Success' } : null;
    const useReviewableEdits = (currentMessages: ClaudeMessage[]) => {
      const fileChangesRef = useRef<FileChangeSummary[]>([]);
      const management = useFileChangesManagement({ ...makeOptions(currentMessages, 'mixed-codex'),
        currentProvider: 'codex', fileChangesRef });
      const files = useFileChanges({ messages: currentMessages, currentSessionId: 'mixed-codex',
        getContentBlocks, findToolResult, ignoredLedgerKeys: management.ignoredLedgerKeys });
      fileChangesRef.current = files;
      return { ...management, files };
    };
    const { result, rerender, unmount } = renderHook(useReviewableEdits, { initialProps: messages });
    expect(result.current.files.map(file => file.filePath).sort()).toEqual(['/legacy.ts', '/native.ts']);
    act(() => {
      if (action === 'keep') result.current.handleKeepAll();
      else if (action === 'discard') result.current.handleDiscardAll(result.current.files);
      else for (const file of result.current.files) result.current.handleUndoFile(file.filePath);
    });
    expect(result.current.files).toEqual([]);
    const laterMessages = [...messages,
      tool('legacy-later', 'Edit', { file_path: '/legacy.ts', old_string: 'after', new_string: 'next' })];
    rerender(laterMessages);
    expect(result.current.files).toMatchObject([{ filePath: '/legacy.ts', operations: [{ newString: 'next' }] }]);
    unmount();
    const restored = renderHook(useReviewableEdits, { initialProps: laterMessages });
    expect(restored.result.current.files).toMatchObject([{ filePath: '/legacy.ts', operations: [{ newString: 'next' }] }]);
  });

  it('remembers reviewed operations rather than hiding all future edits of a path', () => {
    const fileChangesRef = { current: [{ filePath: '/one.ts', operations: [{ ledgerKey: 'first' }] },
      { filePath: '/two.ts', operations: [{ ledgerKey: 'second' }] }] };
    const options = { ...makeOptions(makeMessages(2), 'native-session'), currentProvider: 'codex', fileChangesRef };
    const { result, unmount } = renderHook(() => useFileChangesManagement(options));
    act(() => result.current.handleUndoFile('/one.ts'));
    expect(result.current.processedFiles).toEqual([]);
    expect(result.current.ignoredLedgerKeys).toEqual(['first']);
    fileChangesRef.current = [{ filePath: '/one.ts', operations: [{ ledgerKey: 'next' }] },
      { filePath: '/two.ts', operations: [{ ledgerKey: 'second' }] }];
    act(() => result.current.handleKeepAll());
    expect(result.current.ignoredLedgerKeys).toEqual(['first', 'next', 'second']);
    unmount();
    const restored = renderHook(() => useFileChangesManagement(options));
    expect(restored.result.current.ignoredLedgerKeys).toEqual(['first', 'next', 'second']);
  });

  it('checkpoints the submitted operations if new edits arrive before the undo result', () => {
    const fileChangesRef = { current: [{ filePath: '/one.ts', operations: [{ ledgerKey: 'new-edit' }] }] };
    const { result } = renderHook(() => useFileChangesManagement({ ...makeOptions([], 'native'), currentProvider: 'codex', fileChangesRef }));
    act(() => result.current.handleUndoFile('/one.ts', ['old-edit']));
    expect(result.current.ignoredLedgerKeys).toEqual(['old-edit']);
    act(() => window.handleDiffResult?.(JSON.stringify({ filePath: '/one.ts', action: 'APPLY' })));
    expect(result.current.ignoredLedgerKeys).toEqual(['old-edit', 'new-edit']);
    act(() => result.current.handleDiscardAll([{ filePath: '/two.ts', operations: [{ ledgerKey: 'two' }] }]));
    expect(result.current.ignoredLedgerKeys).toContain('two');
  });

  it('does not hide edits when a saved checkpoint is malformed or belongs to another session', () => {
    localStorage.setItem('codex-reviewed-edits-native', '{broken');
    const { result, rerender } = renderHook(props => useFileChangesManagement(props), {
      initialProps: { ...makeOptions([], 'native'), currentProvider: 'codex' },
    });
    expect(result.current.ignoredLedgerKeys).toEqual([]);
    localStorage.setItem('codex-reviewed-edits-other', '[42]');
    rerender({ ...makeOptions([], 'other'), currentProvider: 'codex' });
    expect(result.current.ignoredLedgerKeys).toEqual([]);
    rerender({ ...makeOptions([], null), currentProvider: 'codex' });
    expect(result.current.ignoredLedgerKeys).toEqual([]);
  });
});

describe('Claude review compatibility', () => {
  afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });
  it('persists undo and discard, restores on reload and keeps sessions isolated', () => {
    const options = makeOptions(makeMessages(3), 'claude-one');
    const { result, unmount } = renderHook(() => useFileChangesManagement(options));
    act(() => result.current.handleUndoFile('/one.ts'));
    act(() => result.current.handleUndoFile('/one.ts'));
    act(() => result.current.handleDiscardAll([{ filePath: '/two.ts' }, { filePath: '/one.ts' }]));
    expect(result.current.processedFiles).toEqual(['/one.ts', '/two.ts']);
    unmount();
    const restored = renderHook(props => useFileChangesManagement(props), { initialProps: options });
    expect(restored.result.current.processedFiles).toEqual(['/one.ts', '/two.ts']);
    act(() => restored.result.current.handleKeepAll());
    expect(restored.result.current.processedFiles).toEqual([]);
    restored.unmount();
    const reloaded = renderHook(props => useFileChangesManagement(props), { initialProps: options });
    reloaded.rerender(makeOptions([], 'claude-two'));
    expect(reloaded.result.current.processedFiles).toEqual([]);
  });

  it('only marks successful Diff actions and tolerates incomplete callbacks', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useFileChangesManagement(makeOptions([], 'diff')));
    act(() => {
      window.handleRemoveFileFromEdits?.('broken');
      window.handleRemoveFileFromEdits?.('{}');
      window.handleDiffResult?.('broken');
      window.handleDiffResult?.(JSON.stringify({ filePath: '/failed.ts', action: 'APPLY', error: 'write failed' }));
      window.handleDiffResult?.(JSON.stringify({ filePath: '/dismissed.ts', action: 'DISMISS' }));
    });
    expect(result.current.processedFiles).toEqual([]);
    act(() => {
      window.handleDiffResult?.(JSON.stringify({ filePath: '/accepted.ts', action: 'APPLY' }));
      window.handleDiffResult?.(JSON.stringify({ filePath: '/accepted.ts', action: 'APPLY' }));
      window.handleRemoveFileFromEdits?.(JSON.stringify({ filePath: '/rejected.ts' }));
    });
    expect(result.current.processedFiles).toEqual(['/accepted.ts', '/rejected.ts']);
  });
});

describe('Native Diff APPLY receipts', () => {
  afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });
  const path = '/shared.ts';
  const nativeEdit = (id: string, before: string, after: string): ClaudeMessage => ({
    type: 'assistant', raw: { uuid: id, message: { content: [{ type: 'tool_use', id, name: 'file_change',
      input: { status: 'completed', changes: [{ path, kind: 'update', diff: `@@ -1 +1 @@\n-${before}\n+${after}` }] },
    }] } },
  });
  const getContentBlocks = (message: ClaudeMessage): ClaudeContentBlock[] =>
    typeof message.raw === 'object' && Array.isArray(message.raw.message?.content)
      ? message.raw.message.content.filter((block): block is ClaudeContentBlock => block.type !== 'tool_result') : [];
  const findToolResult = () => null;
  interface LedgerProps { sessionId: string | null; messages: ClaudeMessage[] }
  const props = (sessionId: string | null, messages: ClaudeMessage[]): LedgerProps => ({ sessionId, messages });
  const useReviewableLedger = ({ sessionId, messages }: LedgerProps) => {
    const sessionRef = useRef(sessionId);
    sessionRef.current = sessionId;
    const fileChangesRef = useRef<FileChangeSummary[]>([]);
    const management = useFileChangesManagement({ currentSessionId: sessionId, currentSessionIdRef: sessionRef,
      currentProvider: 'codex', messages, fileChangesRef, getContentBlocks, findToolResult });
    const files = useFileChanges({ messages, currentSessionId: sessionId, getContentBlocks, findToolResult,
      ignoredLedgerKeys: management.ignoredLedgerKeys });
    fileChangesRef.current = files;
    return { ...management, files };
  };
  const receipt = (sessionId: string | null, ledgerKeys: string[], error: string | null = null) => {
    act(() => window.handleDiffResult?.(JSON.stringify({ filePath: path, action: 'APPLY',
      sessionId, provider: 'codex', ledgerKeys, error })));
  };
  const keysFor = (files: FileChangeSummary[]) => files.flatMap(file =>
    file.operations.flatMap(operation => operation.ledgerKey ? [operation.ledgerKey] : []));

  it('checkpoints accepted A operations after switching to B and restores A without offering them for undo', () => {
    localStorage.setItem('codex-reviewed-edits-A', JSON.stringify(['reviewed-A']));
    localStorage.setItem('codex-reviewed-edits-B', JSON.stringify(['reviewed-B']));
    const a = [nativeEdit('A-first', 'old', 'accepted A')];
    const b = [nativeEdit('B-first', 'old', 'untouched B')];
    const { result, rerender } = renderHook(useReviewableLedger, { initialProps: props('A', a) });
    const frozenKeys = keysFor(result.current.files);
    expect(frozenKeys).toHaveLength(1);
    rerender(props('B', b));
    receipt('A', frozenKeys);
    expect(result.current.files).toMatchObject([{ filePath: path, operations: [{ newString: 'untouched B' }] }]);
    expect(result.current.ignoredLedgerKeys).toEqual(['reviewed-B']);
    expect(JSON.parse(localStorage.getItem('codex-reviewed-edits-A') ?? '[]')).toEqual(['reviewed-A', ...frozenKeys]);
    expect(JSON.parse(localStorage.getItem('codex-reviewed-edits-B') ?? '[]')).toEqual(['reviewed-B']);
    rerender(props('A', a));
    expect(result.current.files).toEqual([]);
  });

  it('keeps a later edit to the same A path reviewable when the Diff accepts its earlier frozen operations', () => {
    const first = nativeEdit('A-first', 'old', 'accepted A');
    const later = nativeEdit('A-later', 'accepted A', 'later A');
    const { result, rerender } = renderHook(useReviewableLedger, { initialProps: props('A', [first]) });
    const frozenKeys = keysFor(result.current.files);
    rerender(props('A', [first, later]));
    receipt('A', frozenKeys);
    expect(result.current.files).toMatchObject([{ filePath: path, operations: [{ newString: 'later A' }] }]);
    expect(keysFor(result.current.files)).toHaveLength(1);
    expect(keysFor(result.current.files)).not.toContain(frozenKeys[0]);
    expect(result.current.ignoredLedgerKeys).toEqual(frozenKeys);
  });

  it('keeps an explicitly anonymous APPLY origin out of an established B checkpoint', () => {
    const { result, rerender } = renderHook(useReviewableLedger, {
      initialProps: props(null, [nativeEdit('anonymous-first', 'old', 'anonymous')]),
    });
    const frozenKeys = keysFor(result.current.files);
    rerender(props('B', [nativeEdit('B-first', 'old', 'untouched B')]));
    receipt(null, frozenKeys);
    expect(result.current.files).toHaveLength(1);
    expect(result.current.ignoredLedgerKeys).toEqual([]);
    expect(localStorage.getItem('codex-reviewed-edits-B')).toBeNull();
    expect(localStorage.getItem('codex-reviewed-edits-null')).toBeNull();
  });

  it('leaves both sessions reviewable when A APPLY reports a write failure', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = [nativeEdit('A-first', 'old', 'unaccepted A')];
    const b = [nativeEdit('B-first', 'old', 'untouched B')];
    const { result, rerender } = renderHook(useReviewableLedger, { initialProps: props('A', a) });
    const frozenKeys = keysFor(result.current.files);
    rerender(props('B', b));
    receipt('A', frozenKeys, 'The file could not be saved');
    expect(result.current.files).toHaveLength(1);
    expect(result.current.ignoredLedgerKeys).toEqual([]);
    expect(localStorage.getItem('codex-reviewed-edits-A')).toBeNull();
    expect(localStorage.getItem('codex-reviewed-edits-B')).toBeNull();
    rerender(props('A', a));
    expect(result.current.files).toHaveLength(1);
  });
});

describe('Claude Keep All through the real ledger', () => {
  afterEach(() => localStorage.clear());
  const tool = (id: string, name: string, input: ToolInput): ClaudeMessage => ({
    type: 'assistant', raw: { message: { content: [{ type: 'tool_use', id, name, input }] } },
  });
  const edit = (id: string, path: string, before: string, after: string) =>
    tool(id, 'Edit', { file_path: path, old_string: before, new_string: after });
  const getContentBlocks = (message: ClaudeMessage): ClaudeContentBlock[] =>
    typeof message.raw === 'object' && Array.isArray(message.raw.message?.content)
      ? message.raw.message.content as ClaudeContentBlock[] : [];
  const asyncIds = new Set(['agent-bg']);
  const findToolResult = (id?: string): ToolResultBlock | null => id
    ? { type: 'tool_result', tool_use_id: id, content: asyncIds.has(id) ? 'Async agent launched successfully.' : 'ok' } : null;
  const sidechain = (agent: string, path: string): SubagentHistoryResponse => ({
    success: true, toolUseId: agent, messages: [
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: `${agent}-edit`, name: 'Edit',
        input: { file_path: path, old_string: 'x', new_string: 'y' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `${agent}-edit`, content: 'ok' }] } },
    ] } as unknown as SubagentHistoryResponse);
  interface Props { messages: ClaudeMessage[]; histories?: Record<string, SubagentHistoryResponse> }
  const useClaudeEdits = ({ messages, histories }: Props) => {
    const sessionRef = useRef<string | null>('claude-session');
    const fileChangesRef = useRef<FileChangeSummary[]>([]);
    const management = useFileChangesManagement({ currentSessionId: 'claude-session', currentSessionIdRef: sessionRef,
      currentProvider: 'claude', messages, fileChangesRef, getContentBlocks, findToolResult });
    const files = useFileChanges({ messages, currentSessionId: 'claude-session', getContentBlocks, findToolResult,
      confirmedEditKeys: management.confirmedEditKeys, subagentHistories: histories });
    fileChangesRef.current = files;
    return { ...management, files };
  };
  const ops = (files: FileChangeSummary[]) => files.map(file =>
    [file.filePath, file.operations.map(op => `${op.oldString}->${op.newString}`)]);

  it('keeps a byte-identical redo after Keep All visible, also after a reload', () => {
    const first = [edit('e1', '/x.ts', 'foo', 'bar')];
    const { result, rerender, unmount } = renderHook(useClaudeEdits, { initialProps: { messages: first } as Props });
    act(() => result.current.handleKeepAll());
    expect(result.current.files).toEqual([]);
    const later = [...first, edit('e2', '/x.ts', 'bar', 'foo'), edit('e3', '/x.ts', 'foo', 'bar')];
    rerender({ messages: later });
    expect(ops(result.current.files)).toEqual([['/x.ts', ['bar->foo', 'foo->bar']]]);
    unmount();
    const reloaded = renderHook(useClaudeEdits, { initialProps: { messages: later } });
    expect(ops(reloaded.result.current.files)).toEqual([['/x.ts', ['bar->foo', 'foo->bar']]]);
  });

  it('acknowledges the edits made before a patch renamed the file', () => {
    const messages = [edit('e1', '/old.ts', 'a', 'b'), tool('p1', 'apply_patch', { patch:
      '*** Begin Patch\n*** Update File: /old.ts\n*** Move to: /new.ts\n@@\n-b\n+c\n*** End Patch' })];
    const { result } = renderHook(useClaudeEdits, { initialProps: { messages } as Props });
    expect(result.current.files.map(file => file.filePath)).toEqual(['/new.ts']);
    act(() => result.current.handleKeepAll());
    expect(result.current.files).toEqual([]);
  });

  it('hides a finished agent sidechain fetched after Keep All, but not a background agent', () => {
    const messages = [tool('agent-sync', 'Agent', { description: 'd', prompt: 'p' }),
      tool('agent-bg', 'Agent', { description: 'd', prompt: 'p', run_in_background: true })];
    const { result, rerender, unmount } = renderHook(useClaudeEdits, { initialProps: { messages } as Props });
    act(() => result.current.handleKeepAll());
    const histories = { 'agent-sync': sidechain('agent-sync', '/sync.ts'), 'agent-bg': sidechain('agent-bg', '/bg.ts') };
    rerender({ messages, histories });
    expect(result.current.files.map(file => file.filePath)).toEqual(['/bg.ts']);
    unmount();
    const reloaded = renderHook(useClaudeEdits, { initialProps: { messages, histories } });
    expect(reloaded.result.current.files.map(file => file.filePath)).toEqual(['/bg.ts']);
  });
});

describe('Gemini (agy) operation-key checkpoints', () => {
  afterEach(() => localStorage.clear());
  const agyEdit = (id: string, path: string, oldText: string, newText: string): ClaudeMessage => ({
    type: 'assistant', raw: { message: { content: [{ type: 'tool_use', id, name: 'edit_file',
      input: { Path: path, Target: oldText, Replacement: newText } }] } },
  });
  const getContentBlocks = (message: ClaudeMessage): ClaudeContentBlock[] =>
    typeof message.raw === 'object' && Array.isArray(message.raw.message?.content)
      ? message.raw.message.content as ClaudeContentBlock[] : [];
  const findToolResult = (id?: string): ToolResultBlock | null => id
    ? { type: 'tool_result', tool_use_id: id, content: 'ok' } : null;

  const useGeminiEdits = ({ messages }: { messages: ClaudeMessage[] }) => {
    const sessionRef = useRef<string | null>('agy-session');
    const fileChangesRef = useRef<FileChangeSummary[]>([]);
    const management = useFileChangesManagement({ currentSessionId: 'agy-session', currentSessionIdRef: sessionRef,
      currentProvider: 'gemini', messages, fileChangesRef, getContentBlocks, findToolResult });
    const files = useFileChanges({ messages, currentSessionId: 'agy-session', currentProvider: 'gemini',
      getContentBlocks, findToolResult, confirmedEditKeys: management.confirmedEditKeys });
    fileChangesRef.current = files;
    return { ...management, files };
  };

  it('does not acknowledge current edits for an explicit empty diff receipt', () => {
    const messages = [agyEdit('1', '/a.ts', 'v1', 'v2')];
    const { result } = renderHook(useGeminiEdits, { initialProps: { messages } });
    act(() => window.handleDiffResult?.(JSON.stringify({ filePath: '/a.ts', action: 'APPLY',
      sessionId: 'agy-session', provider: 'gemini', ledgerKeys: [] })));
    expect(result.current.confirmedEditKeys.size).toBe(0);
    expect(result.current.files).toHaveLength(1);
  });

  it('ignores malformed tagged receipts for the visible session without using its current keys', () => {
    const messages = [agyEdit('1', '/a.ts', 'v1', 'v2')];
    const { result } = renderHook(useGeminiEdits, { initialProps: { messages } });
    act(() => {
      for (const origin of [
        { sessionId: 'agy-session', provider: 'gemini' },
        { sessionId: 'agy-session', provider: 'gemini', ledgerKeys: null },
        { sessionId: 'agy-session', provider: 'gemini', ledgerKeys: ['wrong-key', 42] },
        { sessionId: 'agy-session', ledgerKeys: ['wrong-key'] },
        { provider: 'gemini', ledgerKeys: [] },
      ]) {
        window.handleDiffResult?.(JSON.stringify({ filePath: '/a.ts', action: 'APPLY', ...origin }));
      }
    });
    expect(result.current.confirmedEditKeys.size).toBe(0);
    expect(result.current.files).toHaveLength(1);
    expect(localStorage.getItem('confirmed-edits-agy-session')).toBeNull();
  });

  it('ignores malformed diff receipts and keeps explicit anonymous origin out of switched sessions', () => {
    const sessionRef: { current: string | null } = { current: 'session-B' };
    const fileChangesRef = { current: [{ filePath: '/a.ts', operations: [{ editKey: 'edit-1' }] }] };
    const { result } = renderHook(() => useFileChangesManagement({
      currentSessionId: null,
      currentSessionIdRef: sessionRef,
      currentProvider: 'gemini',
      messages: [agyEdit('1', '/a.ts', 'v1', 'v2')],
      fileChangesRef,
      getContentBlocks,
      findToolResult,
    }));

    act(() => {
      window.handleDiffResult?.(JSON.stringify({ action: 'APPLY' }));
      window.handleDiffResult?.(JSON.stringify({
        filePath: '/a.ts', action: 'APPLY', sessionId: null, provider: 'gemini', ledgerKeys: ['anon-key'],
      }));
      window.handleDiffResult?.(JSON.stringify({
        filePath: '/a.ts', action: 'APPLY', sessionId: 'other-session', provider: 'gemini', ledgerKeys: null,
      }));
      result.current.handleUndoFile('/a.ts', [42 as unknown as string, '', 'valid-key'], {
        sessionId: 'agy-session', provider: 'gemini',
      });
    });

    expect(result.current.processedFiles).toEqual([]);
    expect(result.current.confirmedEditKeys.size).toBe(0);
    expect(localStorage.getItem('confirmed-edits-session-B')).toBeNull();
    expect(localStorage.getItem('confirmed-edits-other-session')).toBeNull();
    expect(JSON.parse(localStorage.getItem('confirmed-edits-agy-session') ?? '[]')).toEqual(['valid-key']);
  });

  it('keeps future edits to the same path visible after handleDiscardAll, handleUndoFile fallback, and handleRemoveFileFromEdits', () => {
    const first = [agyEdit('1', '/a.ts', 'v1', 'v2'), agyEdit('2', '/b.ts', 'x1', 'x2')];
    const { result, rerender } = renderHook(useGeminiEdits, { initialProps: { messages: first } });
    expect(result.current.files).toHaveLength(2);

    act(() => result.current.handleDiscardAll(result.current.files));
    expect(result.current.files).toEqual([]);
    expect(localStorage.getItem('processed-files-agy-session')).toBeNull();

    const second = [...first, agyEdit('3', '/a.ts', 'v2', 'v3')];
    rerender({ messages: second });
    expect(result.current.files).toMatchObject([{ filePath: '/a.ts', operations: [{ newString: 'v3' }] }]);

    act(() => result.current.handleUndoFile('/a.ts'));
    expect(result.current.files).toEqual([]);

    const third = [...second, agyEdit('4', '/a.ts', 'v3', 'v4')];
    rerender({ messages: third });
    expect(result.current.files).toMatchObject([{ filePath: '/a.ts', operations: [{ newString: 'v4' }] }]);

    act(() => window.handleRemoveFileFromEdits?.(JSON.stringify({ filePath: '/a.ts' })));
    expect(result.current.files).toEqual([]);
    expect(localStorage.getItem('processed-files-agy-session')).toBeNull();

    const fourth = [...third, agyEdit('5', '/a.ts', 'v4', 'v5')];
    rerender({ messages: fourth });
    expect(result.current.files).toMatchObject([{ filePath: '/a.ts', operations: [{ newString: 'v5' }] }]);
  });
});
