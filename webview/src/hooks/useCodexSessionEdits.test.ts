import { act, renderHook } from '@testing-library/react';
import { useCodexSessionEdits } from './useCodexSessionEdits';
import { useFileChanges } from './useFileChanges';
import { sendToJava } from '../utils/bridge';
import type { ClaudeContentBlock, ClaudeMessage } from '../types';

vi.mock('../utils/bridge', () => ({ sendToJava: vi.fn() }));
const edit = (id: string, path: string): ClaudeMessage => ({ type: 'assistant', raw: {
  type: 'assistant', codexThreadId: 'session-a', codexTurnId: id, message: { content: [{ type: 'tool_use', id, name: 'file_change',
    input: { status: 'completed', changes: [{ path, kind: 'add', diff: '+created' }] } }] },
} });
const request = () => vi.mocked(sendToJava).mock.calls.at(-1)![1] as { requestId: string };
const mcp = (turn: string, thread = 'session-a'): ClaudeMessage[] => {
  const meta = { codexThreadId: thread, codexTurnId: turn, codexItemType: 'mcpToolCall' };
  return [
    { type: 'assistant', raw: { ...meta, type: 'assistant', codexItemId: 'shared', message: { content: [
      { type: 'tool_use', id: 'shared', name: 'apply_patch', input: { server: 'jetbrains', arguments: {
        projectPath: '/proj', patch: '*** Begin Patch\n*** Add File: ' + turn + '.ts\n+created\n*** End Patch',
      } } },
    ] } } },
    { type: 'user', raw: { ...meta, type: 'user', codexItemId: 'shared:result', message: { content: [
      { type: 'tool_result', tool_use_id: 'shared', is_error: false, content: '' },
    ] } } },
  ];
};
const deliver = (requestId: string, threadId: string, messages: ClaudeMessage[]) => act(() => {
  window.dispatchEvent(new CustomEvent('codex-native-data', { detail: { requestType: 'codex_native_read_thread',
    requestId, thread: { id: threadId }, fileChangeMessages: messages.map(message => message.raw) } }));
});

describe('whole-session Codex edits', () => {
  beforeEach(() => vi.clearAllMocks());

  it('restores older MCP edits in order, retaining one receipt per turn when the visible page grows', () => {
    const recent = mcp('recent');
    const earlier = [edit('first', '/first.ts'), ...mcp('older'), edit('middle', '/middle.ts')];
    const { result, rerender } = renderHook((visible: ClaudeMessage[]) => {
      const messages = useCodexSessionEdits('codex', 'session-a', visible, false);
      const ledger = useFileChanges({ messages, currentProvider: 'codex', getContentBlocks: message =>
        (typeof message.raw === 'object' ? message.raw.message?.content : []) as ClaudeContentBlock[] });
      return { messages, ledger };
    }, { initialProps: recent });
    deliver(request().requestId, 'session-a', [...mcp('wrong', 'session-b'), ...earlier, ...recent]);
    expect(result.current.messages).toEqual([...earlier, ...recent]);
    expect(result.current.ledger.map(file => file.filePath)).toEqual(['/first.ts', '/middle.ts', '/proj/older.ts', '/proj/recent.ts']);
    rerender([...earlier, ...recent]);
    expect(result.current.messages).toEqual([...earlier, ...recent]);
    expect(result.current.ledger.flatMap(file => file.operations)).toHaveLength(4);
  });

  it('never lends a snapshot receipt to a revised visible MCP call', () => {
    const visible = mcp('recent').slice(0, 1);
    const { result } = renderHook(() => useCodexSessionEdits('codex', 'session-a', visible, false));
    deliver(request().requestId, 'session-a', mcp('recent'));
    expect(result.current).toEqual(visible);
  });

  it.each([{ codexItemId: 'other:result' }, { codexThreadId: 'session-b' }, { codexTurnId: 'other' }])(
    'ignores a receipt from another native item even when the tool id matches (%j)', metadata => {
      const [call, receipt] = mcp('recent');
      const { result } = renderHook(() => useCodexSessionEdits('codex', 'session-a', [], false));
      if (typeof receipt.raw === 'object') Object.assign(receipt.raw, metadata);
      deliver(request().requestId, 'session-a', [call, receipt]);
      expect(result.current).toEqual([]);
    });

  it('retains edits before the loaded page, deduplicates live snapshots and refreshes after a turn', () => {
    const recent = edit('recent', '/recent.ts');
    const { result, rerender } = renderHook(props => useCodexSessionEdits(...props), {
      initialProps: ['codex', 'session-a', [recent], false] as [string, string, ClaudeMessage[], boolean],
    });
    expect(sendToJava).toHaveBeenCalledWith('codex_native_read_thread', expect.objectContaining({
      threadId: 'session-a', params: { fileChangesOnly: true },
    }));
    deliver(request().requestId, 'session-a', [edit('old', '/old.ts'), recent]);
    expect(result.current).toHaveLength(2);
    rerender(['codex', 'session-a', [recent, edit('next', '/next.ts')], true]);
    expect(result.current).toHaveLength(3);
    expect(sendToJava).toHaveBeenCalledTimes(1);
    rerender(['codex', 'session-a', [recent], false]);
    expect(sendToJava).toHaveBeenCalledTimes(2);
  });

  it('rejects late responses from another session and leaves Claude unchanged', () => {
    const visible = [edit('recent', '/recent.ts')];
    const { result, rerender } = renderHook(props => useCodexSessionEdits(...props), {
      initialProps: ['codex', 'session-a', visible, false] as [string, string, ClaudeMessage[], boolean],
    });
    const oldRequest = request().requestId;
    rerender(['codex', 'session-b', [], false]);
    deliver(oldRequest, 'session-a', [edit('old', '/old.ts')]);
    expect(result.current).toHaveLength(0);
    deliver(request().requestId, 'session-a', [edit('wrong', '/wrong.ts')]);
    expect(result.current).toHaveLength(0);
    rerender(['claude', 'session-a', visible, false]);
    expect(result.current).toBe(visible);
  });

  it('retains legacy patch tools and their outcomes when the native ledger lacks them', () => {
    const fallback: ClaudeMessage[] = [
      { type: 'assistant', raw: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'legacy-patch',
        name: 'apply_patch', input: { patch: '*** Begin Patch\n*** Add File: /legacy.ts\n+created\n*** End Patch' } }] } } },
      { type: 'user', raw: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'legacy-patch',
        content: 'Success', is_error: false }] } } },
    ];
    const { result } = renderHook(() => useCodexSessionEdits('codex', 'session-a', fallback, false));
    deliver(request().requestId, 'session-a', [edit('native', '/native.ts')]);
    expect(result.current).toContain(fallback[0]);
    expect(result.current).toContain(fallback[1]);
    expect(result.current).toHaveLength(3);
  });

  it('keeps visible legacy and native edits in their operation order when older edits are added', () => {
    const legacy: ClaudeMessage = { type: 'assistant', raw: { type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'legacy', name: 'apply_patch', input: { patch: '*** Begin Patch\n*** Update File: /same.ts\n@@\n-a\n+b\n*** End Patch' } },
    ] } } };
    const recent = edit('recent', '/same.ts');
    const { result } = renderHook(() => useCodexSessionEdits('codex', 'session-a', [legacy, recent], false));
    deliver(request().requestId, 'session-a', [edit('older', '/older.ts'), recent]);
    expect(result.current.flatMap(message => {
      const blocks = typeof message.raw === 'object' ? message.raw.message?.content : undefined;
      return Array.isArray(blocks) ? blocks.map(block => block.type === 'tool_use' ? block.id : '') : [];
    }))
      .toEqual(['older', 'legacy', 'recent']);
  });
});
