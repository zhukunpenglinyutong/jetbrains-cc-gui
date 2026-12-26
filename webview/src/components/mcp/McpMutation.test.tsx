import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { McpImportDialog } from './McpImportDialog';
import { useServerActions } from './McpSettingsSection/useServerActions';
import type { McpServer } from '../../types/mcp';

const send = vi.hoisted(() => vi.fn((_command: string, _payload: string) => true));
const preview = vi.hoisted(() => vi.fn());
vi.mock('../../utils/bridge', () => ({ sendBridgeEvent: send, sendToJava: preview }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const options = {
  isCodexMode: false, messagePrefix: '', sourceToken: 'profile-a',
  addToast: vi.fn(), loadServers: vi.fn(), closeDropdown: vi.fn(), t: (key: string) => key,
};
const server: McpServer = {
  id: 'a', sourceToken: 'profile-a', enabled: false, server: { command: 'one' },
};
function payload(index: number) {
  return JSON.parse(send.mock.calls[index][1]);
}
function reply(index: number, ok: boolean, entryRevision?: string) {
  window.onMcpMutationResult?.(JSON.stringify({ requestId: payload(index).requestId, ok, entryRevision }));
}

it('keeps the original source on edits and deletes across profile changes', async () => {
  const { result, rerender } = renderHook((sourceToken: string) => useServerActions({ ...options, sourceToken }),
    { initialProps: 'profile-a' });
  act(() => result.current.handleEdit(server));
  rerender('profile-b');
  const edit = result.current.handleSaveServer({ id: 'a', server: { command: 'two' } });
  expect(payload(0)).toMatchObject({ sourceToken: 'profile-a', originalSpec: server.server });
  await act(async () => { reply(0, false); await edit; });
  expect(result.current.showServerDialog).toBe(true);
  act(() => result.current.handleDelete(server));
  const deletion = result.current.confirmDelete();
  expect(payload(1)).toMatchObject({ sourceToken: 'profile-a', originalSpec: server.server });
  await act(async () => { reply(1, false); await deletion; });
  expect(result.current.showConfirmDialog).toBe(true);
});

it('uses the original Codex configuration including its unmodelled field revision', async () => {
  const { result } = renderHook(() => useServerActions({ ...options, messagePrefix: 'codex_', isCodexMode: true }));
  const original = { ...server, entryRevision: 'revision', tool_timeout_sec: 1.75 };
  act(() => result.current.handleEdit(original));
  const save = result.current.handleSaveServer({ id: 'b', server: { command: 'two' } });
  expect(payload(0)).toMatchObject({ oldId: 'a', originalConfig: original });
  await act(async () => { reply(0, true); await save; });
});

it('reports a Claude switch only after the matching host acknowledgement', async () => {
  const { result } = renderHook(() => useServerActions(options));
  const pending = result.current.toggleClaude({ ...server, enabled: true });
  window.onMcpMutationResult?.(JSON.stringify({ requestId: 'stale', ok: true }));
  expect(options.addToast).not.toHaveBeenCalled();
  await act(async () => { reply(0, true); await pending; });
  expect(options.addToast).toHaveBeenCalledExactlyOnceWith('mcp.enabled a', 'success');
});

it.each([false, true])('refreshes a 100-server batch once, Codex=%s', async isCodexMode => {
  const reloadNative = vi.fn();
  const { result } = renderHook(() => useServerActions({
    ...options, isCodexMode, messagePrefix: isCodexMode ? 'codex_' : '', reloadNative,
  }));
  act(() => result.current.handleImportFromCopilot());
  const servers = Array.from({ length: 100 }, (_, index) => ({ ...server, id: String(index) }));
  const saved = result.current.handleImportServers(servers);
  for (let index = 0; index < servers.length; index++) {
    expect(payload(index)).toMatchObject({ id: String(index), deferRefresh: true });
    expect(options.loadServers).not.toHaveBeenCalled();
    await act(async () => reply(index, true));
  }
  expect(await saved).toBe(100);
  expect(options.loadServers).toHaveBeenCalledTimes(1);
  expect(reloadNative).toHaveBeenCalledTimes(isCodexMode ? 1 : 0);
  expect(options.addToast).toHaveBeenCalledExactlyOnceWith('mcp.added 100', 'success');
});

it('refreshes an interrupted import only while the same provider is mounted', async () => {
  const { result, rerender } = renderHook((codex: boolean) => useServerActions({ ...options, isCodexMode: codex }),
    { initialProps: false });
  act(() => result.current.handleImportFromCopilot());
  const saved = result.current.handleImportServers([server, { ...server, id: 'next' }]);
  act(() => result.current.setShowImportDialog(false));
  await act(async () => reply(0, true));
  expect(await saved).toBe(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(options.loadServers).toHaveBeenCalledTimes(1);

  const cancelled = result.current.handleImportServers([server]);
  rerender(true);
  expect(await cancelled).toBe(0);
  expect(options.loadServers).toHaveBeenCalledTimes(1);
});

it('keeps failed and unsent Copilot rows and retries only those rows', async () => {
  const onClose = vi.fn();
  function Panel() {
    const actions = useServerActions(options);
    return actions.showImportDialog
      ? <McpImportDialog onClose={onClose} onImport={actions.handleImportServers} />
      : <button onClick={actions.handleImportFromCopilot}>open</button>;
  }
  render(<Panel />);
  fireEvent.click(screen.getByText('open'));
  const input = screen.getByRole('textbox') as HTMLTextAreaElement;
  const ids = ['X', 'Y', 'Z'];
  const servers = Object.fromEntries(ids.map(id => [id, { command: id }]));
  fireEvent.change(input, { target: { value: JSON.stringify({ servers }) } });
  fireEvent.click(screen.getByText('mcp.import.previewButton'));
  act(() => window.updateCopilotImportPreview?.(JSON.stringify({
    requestId: preview.mock.calls[0][1].requestId,
    servers: ids.map(id => ({ id, server: servers[id] })),
  })));
  fireEvent.click(screen.getByText('mcp.import.confirm'));
  expect(payload(0)).toMatchObject({ id: 'X', sourceToken: 'profile-a', deferRefresh: true });
  await act(async () => reply(0, true));
  expect(payload(1).id).toBe('Y');
  expect(options.loadServers).not.toHaveBeenCalled();
  await act(async () => reply(1, false));
  expect(options.loadServers).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(Object.keys(JSON.parse(input.value).servers)).toEqual(['Y', 'Z']));
  expect(onClose).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('mcp.import.confirm'));
  await act(async () => reply(2, true));
  await act(async () => reply(3, true));
  expect(options.loadServers).toHaveBeenCalledTimes(2);
  expect([0, 1, 2, 3].map(index => payload(index).id)).toEqual(['X', 'Y', 'Y', 'Z']);
  expect(onClose).toHaveBeenCalledOnce();
});

it('ignores a delayed preview for input that was replaced', () => {
  render(<McpImportDialog onClose={vi.fn()} onImport={vi.fn()} />);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '{"servers":{"a":{"command":"one"}}}' } });
  fireEvent.click(screen.getByText('mcp.import.previewButton'));
  fireEvent.change(input, { target: { value: '{"servers":{}}' } });
  act(() => window.updateCopilotImportPreview?.(JSON.stringify({
    requestId: preview.mock.calls[0][1].requestId, servers: [server],
  })));
  expect((screen.getByText('mcp.import.confirm') as HTMLButtonElement).disabled).toBe(true);
});

it.each([false, true])('uses the last confirmed values for a second edit (Codex %s)', async isCodexMode => {
  const { result } = renderHook(() => useServerActions({
    ...options, isCodexMode, messagePrefix: isCodexMode ? 'codex_' : '',
  }));
  const row = { ...server, sourceScope: isCodexMode ? undefined : 'global' as const,
    server: { command: 'node', args: ['first.js'] } };
  act(() => result.current.handleEdit(row));
  const second = { ...row, server: { command: 'node', args: ['second.js'] } };
  const save = result.current.handleSaveServer(second);
  await act(async () => { reply(0, true, 'second-revision'); await save; });
  const revert = result.current.handleSaveServer(row);
  if (isCodexMode) expect(payload(1).originalConfig.entryRevision).toBe('second-revision');
  expect(isCodexMode ? payload(1).originalConfig.server : payload(1).originalSpec).toEqual(second.server);
  expect(payload(1).server).toEqual(row.server);
  await act(async () => { reply(1, true); await revert; });
});
