import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import StatusPanel from './StatusPanel';
import { undoFileChanges, sendBridgeEvent } from '../../utils/bridge';

vi.mock('../../utils/bridge', () => ({ undoFileChanges: vi.fn(), sendBridgeEvent: vi.fn(), openFile: vi.fn(), showEditableDiff: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('StatusPanel', () => {
  beforeEach(() => vi.clearAllMocks());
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
    const onUndoFile = vi.fn();
    const props = { currentProvider: 'gemini', currentSessionId: 'agy', todos: [], subagents: [], onUndoFile };
    const { rerender } = render(<StatusPanel {...props} fileChanges={[file('submitted')]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    rerender(<StatusPanel {...props} fileChanges={[file('newer')]} />);
    act(() => window.onUndoAllFileResult?.(JSON.stringify({ success: true })));
    expect(onUndoFile).toHaveBeenCalledExactlyOnceWith('/one.ts', ['submitted']);
  });

  it('submits only the edits present when the discard confirmation opened', () => {
    const onDiscardAll = vi.fn();
    const submitted = file('submitted');
    const props = { currentProvider: 'claude', currentSessionId: 'session', todos: [], subagents: [], onDiscardAll };
    const { rerender } = render(<StatusPanel {...props} fileChanges={[submitted]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    rerender(<StatusPanel {...props} fileChanges={[submitted, file('later', '/two.ts')]} />);
    fireEvent.click(screen.getByText('common.confirm'));
    const [type, json] = vi.mocked(sendBridgeEvent).mock.calls.at(-1)!;
    expect(type).toBe('undo_all_file_changes');
    expect(JSON.parse(json!).files).toEqual([{
      filePath: submitted.filePath, status: submitted.status, operations: submitted.operations,
    }]);
    act(() => window.onUndoAllFileResult?.(JSON.stringify({ success: true })));
    expect(onDiscardAll).toHaveBeenCalledExactlyOnceWith([submitted]);
  });

  it('matches each concurrently undone file with its submitted ledger keys', () => {
    const onUndoFile = vi.fn();
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="codex" currentSessionId="session"
      onUndoFile={onUndoFile} fileChanges={[file('first'), file('second', '/two.ts')]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getAllByTitle('statusPanel.undoChanges')[0]);
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    fireEvent.click(screen.getAllByTitle('statusPanel.undoChanges')[1]);
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    expect(screen.getAllByTitle('statusPanel.undoChanges').every(button => (button as HTMLButtonElement).disabled)).toBe(true);
    expect((screen.getByTitle('statusPanel.discardAll') as HTMLButtonElement).disabled).toBe(true);
    act(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: '/one.ts' })));
    expect(onUndoFile).toHaveBeenLastCalledWith('/one.ts', ['first']);
    expect((screen.getAllByTitle('statusPanel.undoChanges')[1] as HTMLButtonElement).disabled).toBe(true);
    act(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: '/two.ts' })));
    expect(onUndoFile).toHaveBeenLastCalledWith('/two.ts', ['second']);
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
    const onUndoFile = vi.fn();
    const props = { todos: [], subagents: [], currentProvider: 'codex', currentSessionId: 'same-session', onUndoFile, fileChanges: [file('first')] };
    const { rerender } = render(<StatusPanel {...props} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    rerender(<StatusPanel {...props} fileChanges={[file('next')]} />);
    act(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: '/one.ts' })));
    expect(onUndoFile).toHaveBeenCalledWith('/one.ts', ['first']);
  });

  it('keeps a pending AGY undo independent of malformed replies and Diff rejections on the same path', () => {
    const onUndoFile = vi.fn();
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="gemini" currentSessionId="same-session"
      onUndoFile={onUndoFile} fileChanges={[file('undo-key')]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    const base = { success: true, filePath: '/one.ts', sessionId: 'same-session', provider: 'gemini' };

    act(() => window.onUndoFileResult?.(JSON.stringify({ ...base, ledgerKeys: null })));
    expect(onUndoFile).not.toHaveBeenCalled();
    act(() => window.onUndoFileResult?.(JSON.stringify({ ...base, ledgerKeys: ['diff-key'] })));
    expect(onUndoFile).toHaveBeenCalledWith('/one.ts', ['diff-key'], {
      sessionId: 'same-session', provider: 'gemini', ledgerKeys: ['diff-key'],
    });
    expect((screen.getByTitle('statusPanel.undoChanges') as HTMLButtonElement).disabled).toBe(true);
    act(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: '/one.ts' })));
    expect(onUndoFile).toHaveBeenLastCalledWith('/one.ts', ['undo-key']);
    act(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: '/one.ts' })));
    expect(onUndoFile).toHaveBeenCalledTimes(2);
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
    const onUndoFile = vi.fn();
    const onDiscardAll = vi.fn();
    const props = { todos: [], subagents: [], currentProvider: 'codex', currentSessionId: 'session', onUndoFile, onDiscardAll,
      fileChanges: [file('first'), file('second', '/two.ts')] };
    const { rerender } = render(<StatusPanel {...props} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    expect(sendBridgeEvent).toHaveBeenCalledWith('undo_all_file_changes', JSON.stringify({ files: props.fileChanges.map(({ filePath, status, operations }) => ({ filePath, status, operations })) }));
    act(() => window.onUndoAllFileResult?.(JSON.stringify({ success: false, successfulFiles: ['/one.ts'], error: 'two failed' })));
    expect(onUndoFile).toHaveBeenCalledWith('/one.ts', ['first']);
    expect(onDiscardAll).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    rerender(<StatusPanel {...props} currentSessionId="another" />);
    act(() => window.onUndoAllFileResult?.(JSON.stringify({ success: true })));
    expect(onUndoFile).toHaveBeenNthCalledWith(2, '/one.ts', ['first'], { sessionId: 'session', provider: 'codex' });
    expect(onUndoFile).toHaveBeenNthCalledWith(3, '/two.ts', ['second'], { sessionId: 'session', provider: 'codex' });
  });
  it('retains native undo metadata and only removes successfully restored files', () => {
    const onUndoFile = vi.fn();
    const onDiscardAll = vi.fn();
    const operations = [{ toolName: 'edit', oldString: 'old', newString: 'new', additions: 1, deletions: 1,
      fileChangeKind: 'update' as const, patch: '@@ -1 +1 @@\n-old\n+new', moveFrom: '/old.ts' }];
    render(<StatusPanel todos={[]} subagents={[]} currentProvider="codex" onUndoFile={onUndoFile} onDiscardAll={onDiscardAll}
      fileChanges={[{ filePath: '/moved.ts', fileName: 'moved.ts', status: 'R', additions: 1, deletions: 1, operations }]} />);
    fireEvent.click(screen.getByText('statusPanel.editsTab'));
    fireEvent.click(screen.getByTitle('statusPanel.undoChanges'));
    fireEvent.click(screen.getByText('statusPanel.confirmUndo'));
    expect(undoFileChanges).toHaveBeenCalledWith('/moved.ts', 'R', operations);
    act(() => window.onUndoFileResult?.(JSON.stringify({ success: false, filePath: '/moved.ts' })));
    fireEvent.click(screen.getByTitle('statusPanel.discardAll'));
    fireEvent.click(screen.getByText('common.confirm'));
    act(() => window.onUndoAllFileResult?.(JSON.stringify({ success: false, successfulFiles: ['/moved.ts', '/unsubmitted.ts'], error: 'other file failed' })));
    expect(onDiscardAll).not.toHaveBeenCalled();
    expect(onUndoFile).toHaveBeenCalledExactlyOnceWith('/moved.ts', [], { sessionId: null, provider: 'codex' });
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
