import { act, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect, useRef, type RefObject } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { useFileUndo } from '../../hooks/useFileUndo';
import { undoFileChanges, sendBridgeEvent } from '../../utils/bridge';
import Panel from './StatusPanel';
import type { StatusPanelProps } from './types';

vi.mock('../../utils/bridge', () => ({ undoFileChanges: vi.fn(), sendBridgeEvent: vi.fn(), openFile: vi.fn(), showEditableDiff: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const ignore = () => {};
function StatusPanel({ onUndoFile = ignore, onUndoFiles = ignore, showPanel = true, bridgeSessionIdRef, ...props }:
  Omit<StatusPanelProps, 'fileUndo'> & Partial<Pick<Parameters<typeof useFileUndo>[0], 'onUndoFile' | 'onUndoFiles'>> & {
    showPanel?: boolean;
    bridgeSessionIdRef?: RefObject<string | null>;
  }) {
  const sessionId = props.currentSessionId ?? null;
  const sessionRef = useRef(sessionId);
  const providerRef = useRef(props.currentProvider);
  useLayoutEffect(() => {
    sessionRef.current = sessionId;
    providerRef.current = props.currentProvider;
  }, [sessionId, props.currentProvider]);
  const fileUndo = useFileUndo({ sessionId, provider: props.currentProvider,
    sessionIdRef: bridgeSessionIdRef ?? sessionRef, providerRef, onUndoFile, onUndoFiles });
  return showPanel ? <Panel {...props} fileUndo={fileUndo} /> : null;
}

function replyToUndo(filePath: string, success = true,
  requestId = vi.mocked(undoFileChanges).mock.calls.filter(([path]) => path === filePath).at(-1)?.[3]) {
  act(() => window.onUndoFileResult?.(JSON.stringify({ success, filePath, requestId })));
}

function batchRequest() {
  const [type, payload] = vi.mocked(sendBridgeEvent).mock.calls.at(-1)!;
  expect(type).toBe('undo_all_file_changes');
  return JSON.parse(payload!);
}

function replyToBatch(result: { success: boolean; error?: string; successfulFiles?: string[] }) {
  act(() => window.onUndoAllFileResult?.(JSON.stringify({ requestId: batchRequest().requestId, ...result })));
}

describe('StatusPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(undoFileChanges).mockReturnValue(true);
    vi.mocked(sendBridgeEvent).mockReturnValue(true);
  });
  const file = (key: string, path = '/one.ts') => ({ filePath: path, fileName: path, status: 'M' as const, additions: 1, deletions: 1,
    operations: [{ toolName: 'edit', oldString: 'old', newString: 'new', additions: 1, deletions: 1, ledgerKey: key, fileChangeKind: 'update' as const }] });

  it('counts a terminal-but-not-done step as settled in the tab progress', () => {
    render(<StatusPanel todos={[
      { content: 'Ship it', status: 'completed' },
      { content: 'Check output', status: 'skipped' },
      { content: 'Fix flaky build', status: 'failed' },
      { content: 'Write docs', status: 'pending' },
    ]} fileChanges={[]} subagents={[]} currentProvider="gemini" />);

    expect(screen.getByText('3/4')).toBeTruthy();
  });

  it('removes every old step when a plan with duplicate titles is replaced', () => {
    const props = { currentProvider: 'gemini', fileChanges: [], subagents: [] };
    const { rerender } = render(<StatusPanel {...props} todos={[
      { content: 'Validate output', status: 'pending' },
      { content: 'Validate output', status: 'completed' },
    ]} />);
    fireEvent.click(screen.getByText('statusPanel.tasksTab'));
    expect(screen.getAllByText('Validate output')).toHaveLength(2);

    rerender(<StatusPanel {...props} todos={[{ content: 'Publish result', status: 'completed' }]} />);
    expect(screen.queryByText('Validate output')).toBeNull();
    expect(screen.getByText('Publish result')).toBeTruthy();
  });

  it('acknowledges only the agy operations submitted for batch undo', () => {
    const onUndoFiles = vi.fn();
    const submitted = file('submitted');
    const props = { currentProvider: 'gemini', currentSessionId: 'agy', todos: [], subagents: [], onUndoFiles };
    const { rerender } = render(<StatusPanel {...props} fileChanges={[submitted]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    rerender(<StatusPanel {...props} fileChanges={[file('newer')]} />);
    replyToBatch({ success: true });
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([submitted], { sessionId: 'agy', provider: 'gemini' });
  });

  it('submits only the edits present when the discard confirmation opened', () => {
    const onUndoFiles = vi.fn();
    const submitted = file('submitted');
    const props = { currentProvider: 'claude', currentSessionId: 'session', todos: [], subagents: [], onUndoFiles };
    const { rerender } = render(<StatusPanel {...props} fileChanges={[submitted]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    rerender(<StatusPanel {...props} fileChanges={[submitted, file('later', '/two.ts')]} />);
    fireEvent.click(screen.getByText('common.confirm'));
    expect(batchRequest().files).toEqual([{
      filePath: submitted.filePath, status: submitted.status, operations: submitted.operations,
    }]);
    replyToBatch({ success: true });
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([submitted], { sessionId: 'session', provider: 'claude' });
  });

  it.each(['single', 'batch'] as const)('refuses a %s confirmation when a tool revises the recorded edit', (kind) => {
    const submitted = file('same-tool');
    const props = { currentProvider: 'gemini', currentSessionId: 'session', todos: [], subagents: [] };
    const { rerender } = render(<StatusPanel {...props} fileChanges={[submitted]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle(kind === 'single' ? 'statusPanel.undoChanges' : 'statusPanel.discardAll'));
    rerender(<StatusPanel {...props} fileChanges={[{
      ...submitted, operations: [{ ...submitted.operations[0], newString: 'corrected replacement' }],
    }]} />);
    fireEvent.click(screen.getByText(kind === 'single' ? 'statusPanel.confirmUndo' : 'common.confirm'));
    expect(undoFileChanges).not.toHaveBeenCalled();
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it.each(['single', 'batch'] as const)('requires a fresh %s confirmation when another edit touches the same file', (kind) => {
    const submitted = file('first');
    const props = { currentProvider: 'gemini', currentSessionId: 'session', todos: [], subagents: [] };
    const { rerender } = render(<StatusPanel {...props} fileChanges={[submitted]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle(kind === 'single' ? 'statusPanel.undoChanges' : 'statusPanel.discardAll'));
    rerender(<StatusPanel {...props} fileChanges={[{
      ...submitted, operations: [...submitted.operations, ...file('later').operations],
    }]} />);
    fireEvent.click(screen.getByText(kind === 'single' ? 'statusPanel.confirmUndo' : 'common.confirm'));
    expect(undoFileChanges).not.toHaveBeenCalled();
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('matches each concurrently undone file with its submitted ledger keys', () => {
    const onUndoFiles = vi.fn();
    const first = file('first');
    const second = file('second', '/two.ts');
    const origin = { sessionId: 'session', provider: 'codex' };
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="codex" currentSessionId="session"
      onUndoFiles={onUndoFiles} fileChanges={[first, second]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getAllByTitle('statusPanel.undoChanges')[0]);
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    fireEvent.click(screen.getAllByTitle('statusPanel.undoChanges')[1]);
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    expect(screen.getAllByTitle('statusPanel.undoChanges').every(button => (button as HTMLButtonElement).disabled)).toBe(true);
    expect((screen.getByTitle('statusPanel.discardAll') as HTMLButtonElement).disabled).toBe(true);
    replyToUndo('/one.ts');
    expect(onUndoFiles).toHaveBeenLastCalledWith([first], origin);
    expect((screen.getAllByTitle('statusPanel.undoChanges')[1] as HTMLButtonElement).disabled).toBe(true);
    replyToUndo('/two.ts');
    expect(onUndoFiles).toHaveBeenLastCalledWith([second], origin);
  });

  it('releases waiting states when a corrupted result payload cannot be parsed', () => {
    vi.mocked(sendBridgeEvent).mockReturnValue(true);
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="codex" currentSessionId="session"
      fileChanges={[file('first')]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    act(() => window.onUndoFileResult?.('not-json'));
    expect((screen.getByTitle('statusPanel.undoChanges') as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    act(() => window.onUndoAllFileResult?.('not-json'));
    expect((screen.getByTitle('statusPanel.discardAll') as HTMLButtonElement).disabled).toBe(false);
  });

  it('releases single and batch undo waiting states when dispatch fails', () => {
    vi.mocked(undoFileChanges).mockReturnValueOnce(false);
    vi.mocked(sendBridgeEvent).mockReturnValueOnce(false);
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="codex" fileChanges={[file('first')]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    expect((screen.getByTitle('statusPanel.undoChanges') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    expect((screen.getByTitle('statusPanel.discardAll') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTitle('statusPanel.undoChanges') as HTMLButtonElement).disabled).toBe(false);
  });
  it('reviews only the submitted undo keys when the conversation advances', () => {
    const onUndoFiles = vi.fn();
    const props = { todos: [], subagents: [], currentProvider: 'codex', currentSessionId: 'same-session', onUndoFiles, fileChanges: [file('first')] };
    const { rerender } = render(<StatusPanel {...props} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    rerender(<StatusPanel {...props} fileChanges={[file('next')]} />);
    replyToUndo('/one.ts');
    expect(onUndoFiles).toHaveBeenCalledWith(props.fileChanges, { sessionId: 'same-session', provider: 'codex' });
  });

  it('keeps a pending AGY undo independent of malformed replies and Diff rejections on the same path', () => {
    const onUndoFile = vi.fn();
    const onUndoFiles = vi.fn();
    const submitted = file('undo-key');
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="gemini" currentSessionId="same-session"
      onUndoFile={onUndoFile} onUndoFiles={onUndoFiles} fileChanges={[submitted]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    const base = { success: true, filePath: '/one.ts', sessionId: 'same-session', provider: 'gemini' };

    act(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: '/one.ts', requestId: null })));
    expect(onUndoFiles).not.toHaveBeenCalled();
    expect(screen.getByTitle('statusPanel.showDiff')).toHaveProperty('disabled', true);
    expect(screen.getByTitle('statusPanel.keepAll')).toHaveProperty('disabled', true);
    act(() => window.onUndoFileResult?.(JSON.stringify({ ...base, ledgerKeys: null })));
    expect(onUndoFile).not.toHaveBeenCalled();
    act(() => window.onUndoFileResult?.(JSON.stringify({ ...base, ledgerKeys: ['diff-key'] })));
    expect(onUndoFile).toHaveBeenCalledWith('/one.ts', ['diff-key'], {
      sessionId: 'same-session', provider: 'gemini', ledgerKeys: ['diff-key'],
    });
    expect((screen.getByTitle('statusPanel.undoChanges') as HTMLButtonElement).disabled).toBe(true);
    replyToUndo('/one.ts');
    replyToUndo('/one.ts');
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([submitted], { sessionId: 'same-session', provider: 'gemini' });
    expect(onUndoFile).toHaveBeenCalledTimes(1);
  });

  it('ignores the previous receipt when a malformed reply is followed by another undo of the same path', () => {
    const onUndoFiles = vi.fn();
    const props = { currentProvider: 'gemini', currentSessionId: 'agy', todos: [], subagents: [], onUndoFiles };
    const next = file('second');
    const { rerender } = render(<StatusPanel {...props} fileChanges={[file('first')]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    const oldRequestId = vi.mocked(undoFileChanges).mock.calls[0][3];
    act(() => window.onUndoFileResult?.('not-json'));
    rerender(<StatusPanel {...props} fileChanges={[next]} />);
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    replyToUndo('/one.ts', true, oldRequestId);
    expect(onUndoFiles).not.toHaveBeenCalled();
    expect((screen.getByTitle('statusPanel.undoChanges') as HTMLButtonElement).disabled).toBe(true);
    replyToUndo('/one.ts');
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([next], { sessionId: 'agy', provider: 'gemini' });
  });

  it('settles an undo from a reply that predates request IDs', () => {
    const onUndoFiles = vi.fn();
    const submitted = file('legacy');
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="codex" currentSessionId="session"
      onUndoFiles={onUndoFiles} fileChanges={[submitted]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    act(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: '/one.ts' })));
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([submitted], { sessionId: 'session', provider: 'codex' });
    expect((screen.getByTitle('statusPanel.undoChanges') as HTMLButtonElement).disabled).toBe(false);
  });

  it('settles a batch undo from a reply that predates request IDs', () => {
    const onUndoFiles = vi.fn();
    const submitted = file('legacy-batch');
    const props = { currentProvider: 'gemini', currentSessionId: 'agy', todos: [], subagents: [], onUndoFiles };
    render(<StatusPanel {...props} fileChanges={[submitted]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    act(() => window.onUndoAllFileResult?.(JSON.stringify({ success: true, requestId: null })));
    expect(onUndoFiles).not.toHaveBeenCalled();
    act(() => window.onUndoAllFileResult?.(JSON.stringify({ success: true })));
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([submitted], { sessionId: 'agy', provider: 'gemini' });
    expect((screen.getByTitle('statusPanel.discardAll') as HTMLButtonElement).disabled).toBe(false);
  });

  it('allows another session to discard different files and settles each batch by request ID', () => {
    const onUndoFiles = vi.fn();
    const first = file('first', '/first.ts');
    const second = file('second', '/second.ts');
    const props = { currentProvider: 'gemini', todos: [], subagents: [], onUndoFiles };
    const { rerender } = render(<StatusPanel {...props} currentSessionId="first" fileChanges={[first]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    const firstRequestId = batchRequest().requestId;

    rerender(<StatusPanel {...props} currentSessionId="second" fileChanges={[second]} />);
    if (!screen.queryByTitle('statusPanel.discardAll')) fireEvent.click(screen.getByText('statusPanel.editsTab'));
    expect(screen.getByTitle('statusPanel.discardAll')).toHaveProperty('disabled', false);
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));

    act(() => window.onUndoAllFileResult?.(JSON.stringify({ success: true, requestId: firstRequestId })));
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([first], { sessionId: 'first', provider: 'gemini' });
    expect(screen.getByTitle('statusPanel.discardAll')).toHaveProperty('disabled', true);
    replyToBatch({ success: true });
    expect(onUndoFiles).toHaveBeenLastCalledWith([second], { sessionId: 'second', provider: 'gemini' });
    expect(screen.getByTitle('statusPanel.discardAll')).toHaveProperty('disabled', false);
  });

  it('handles submitted undo while the status panel is unmounted in settings', () => {
    const onUndoFiles = vi.fn();
    const submitted = file('first');
    const props = { currentProvider: 'gemini', currentSessionId: 'agy', todos: [], subagents: [], fileChanges: [submitted], onUndoFiles };
    const { rerender } = render(<StatusPanel {...props} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    rerender(<StatusPanel {...props} showPanel={false} />);
    expect(screen.queryByText('statusPanel.editsTab')).toBeNull();
    replyToUndo('/one.ts');
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([submitted], { sessionId: 'agy', provider: 'gemini' });
  });

  it('refuses to submit a confirmation after Java changes the session before React commits', () => {
    const sessionRef = { current: 'old' };
    render(<StatusPanel currentProvider="gemini" currentSessionId="old" bridgeSessionIdRef={sessionRef}
      todos={[]} subagents={[]} fileChanges={[file('first')]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    sessionRef.current = 'new';
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    expect(undoFileChanges).not.toHaveBeenCalled();
  });

  it('closes an old AGY undo confirmation when the conversation changes', () => {
    const props = { currentProvider: 'gemini', todos: [], subagents: [] };
    const { rerender } = render(<StatusPanel {...props} currentSessionId="A" fileChanges={[file('first')]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    expect(screen.getByText('statusPanel.confirmUndo')).toBeTruthy();

    rerender(<StatusPanel {...props} currentSessionId="B" fileChanges={[file('second')]} />);
    expect(screen.queryByText('statusPanel.confirmUndo')).toBeNull();
    expect(undoFileChanges).not.toHaveBeenCalled();
  });

  it('keeps failed batch files reviewable and isolates a late result after switching sessions', () => {
    const onUndoFiles = vi.fn();
    const props = { todos: [], subagents: [], currentProvider: 'codex', currentSessionId: 'session', onUndoFiles,
      fileChanges: [file('first'), file('second', '/two.ts')] };
    const { rerender } = render(<StatusPanel {...props} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    expect(batchRequest().files).toEqual(props.fileChanges.map(({ filePath, status, operations }) => ({ filePath, status, operations })));
    const origin = { sessionId: 'session', provider: 'codex' };
    replyToBatch({ success: false, successfulFiles: ['/one.ts'], error: 'two failed' });
    expect(onUndoFiles).toHaveBeenNthCalledWith(1, [props.fileChanges[0]], origin);
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    rerender(<StatusPanel {...props} currentSessionId="another" />);
    replyToBatch({ success: true });
    expect(onUndoFiles).toHaveBeenNthCalledWith(2, props.fileChanges, origin);
  });
  it('retains native undo metadata and only removes successfully restored files', () => {
    const onUndoFiles = vi.fn();
    const operations = [{ toolName: 'edit', oldString: 'old', newString: 'new', additions: 1, deletions: 1,
      fileChangeKind: 'update' as const, patch: '@@ -1 +1 @@\n-old\n+new', moveFrom: '/old.ts' }];
    const moved = { filePath: '/moved.ts', fileName: 'moved.ts', status: 'R' as const, additions: 1, deletions: 1, operations };
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="codex" onUndoFiles={onUndoFiles} fileChanges={[moved]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    expect(undoFileChanges).toHaveBeenCalledWith('/moved.ts', 'R', operations, expect.any(String));
    replyToUndo('/moved.ts', false);
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    replyToBatch({ success: false, successfulFiles: ['/moved.ts', '/unsubmitted.ts'], error: 'other file failed' });
    expect(onUndoFiles).toHaveBeenCalledExactlyOnceWith([moved], {
      sessionId: null, provider: 'codex', transcriptIdentity: expect.any(String),
    });
  });
  it.each([
    ['codex', 'statusPanel.todoTab'],
    ['claude', 'statusPanel.tasksTab'],
  ])('uses the provider-specific todo label for %s', (currentProvider, expectedLabel) => {
    render(
      <StatusPanel
        todos={[]}
        fileChanges={[]}
        subagents={[]}
        currentProvider={currentProvider}
      />,
    );

    expect(screen.getByText(expectedLabel)).toBeTruthy();
  });
});
