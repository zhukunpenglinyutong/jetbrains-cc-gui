import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { McpServer } from '../../types/mcp';
import { McpServerDialog } from './McpServerDialog';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(cleanup);

const original: McpServer = {
  id: 'alpha', enabled: false, server: { command: 'old', type: 'stdio' },
};

function edit(server: McpServer | null, currentProvider = 'claude') {
  const onSave = vi.fn();
  const onClose = vi.fn();
  render(<McpServerDialog server={server} currentProvider={currentProvider} existingIds={['alpha', 'beta']}
    onSave={onSave} onClose={onClose} />);
  const editor = screen.getByRole('textbox') as HTMLTextAreaElement;
  function save(value: unknown) {
    fireEvent.change(editor, { target: { value: JSON.stringify(value) } });
    fireEvent.click(screen.getByRole('button', { name: 'common.confirm' }));
  }
  return { editor, save, onSave, onClose };
}

describe('MCP configuration editing', () => {
  it('keeps the original identity and disabled state for direct edits', () => {
    const { save, onSave } = edit(original);
    save({ command: 'new' });
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ id: 'alpha', enabled: false }));
  });

  it('round trips Codex options and accepts an explicitly empty tool list', () => {
    const options = { startup_timeout_sec: 20, tool_timeout_sec: 60, enabled_tools: ['read'], disabled_tools: ['write'] };
    const { editor, save, onSave } = edit({ ...original, ...options }, 'codex');
    const data = JSON.parse(editor.value);
    expect(data.mcpServers.alpha).toMatchObject({ ...options, enabled: false });
    data.mcpServers.alpha.enabled_tools = [];
    save(data);
    expect(onSave.mock.calls[0][0]).toMatchObject({ ...options, enabled: false, enabled_tools: [] });
    expect(onSave.mock.calls[0][0].server).toEqual(original.server);
  });

  it('places Codex example options on the host envelope for new entries', () => {
    const { save, onSave } = edit(null, 'codex');
    save({ mcpServers: { fresh: { command: 'new', startup_timeout_sec: 20, enabled: false } } });
    expect(onSave.mock.calls[0][0]).toMatchObject({ id: 'fresh', enabled: false, startup_timeout_sec: 20 });
  });

  it.each([{ beta: { command: 'x' } }, { alpha: { command: 'x' }, gamma: { command: 'y' } }])(
    'keeps the draft open when the edit has an occupied or ambiguous target', mcpServers => {
      const { save, onSave, onClose } = edit(original);
      save({ mcpServers });
      expect(onSave).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    },
  );
});

it('keeps only the unsaved entries in the draft after a partial import', async () => {
  const { save, onSave, editor, onClose } = edit(null);
  onSave.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  save({ mcpServers: { one: { command: 'a' }, two: { command: 'b' } } });
  await waitFor(() => expect(JSON.parse(editor.value).mcpServers).toEqual({ two: { command: 'b' } }));
  expect(onClose).not.toHaveBeenCalled();
});

it('selects the raw global entry when the project overrides it', () => {
  const { editor, onSave } = edit({ ...original, sourceScope: 'project', shadowedGlobal: { command: 'global' } });
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'global' } });
  expect(JSON.parse(editor.value).mcpServers.alpha.command).toBe('global');
  fireEvent.click(screen.getByRole('button', { name: 'common.confirm' }));
  expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ editShadowedGlobal: true }));
});

it('round trips a stored Claude display name without adding transport defaults', () => {
  const spec = { command: 'one', name: 'Pretty' };
  const { onSave } = edit({ ...original, name: 'Pretty', server: spec });
  fireEvent.click(screen.getByRole('button', { name: 'common.confirm' }));
  expect(onSave.mock.calls[0][0].server).toEqual(spec);
});

it.each(['args', 'env', 'headers', 'http_headers', 'env_http_headers', 'env_vars'])(
  'rejects an invalid %s without discarding the draft', field => {
    const { editor, onSave, save, onClose } = edit(original, 'codex');
    const draft = { command: 'one', [field]: 'oops' };
    save(draft);
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(JSON.parse(editor.value)).toEqual(draft);
  },
);

it('keeps newer text when a delayed save succeeds', async () => {
  const { editor, onSave, save, onClose } = edit(original);
  let finish!: (ok: boolean) => void;
  onSave.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve; }));
  save({ command: 'first' });
  fireEvent.change(editor, { target: { value: 'new unsaved draft' } });
  finish(true);
  await waitFor(() => expect(screen.getByRole('button', { name: 'common.confirm' })).toBeTruthy());
  expect(editor.value).toBe('new unsaved draft');
  expect(onClose).not.toHaveBeenCalled();
});

it.each([{ name: { x: 1 } }, { headers: { X: 'a' }, http_headers: { X: 'b' } }])(
  'keeps invalid names or ambiguous Codex headers in the editor', extra => {
    const { save, onSave, onClose } = edit(original, 'headers' in extra ? 'codex' : 'claude');
    save({ url: 'https://example.invalid', ...extra });
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  },
);
