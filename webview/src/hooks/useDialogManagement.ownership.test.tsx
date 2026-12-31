import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, expect, it, vi } from 'vitest';
import PermissionDialog from '../components/PermissionDialog';
import { sendBridgeEvent } from '../utils/bridge';
import { useDialogManagement } from './useDialogManagement';

vi.mock('../utils/bridge', async original => ({
  ...await original<typeof import('../utils/bridge')>(), sendBridgeEvent: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

const t = ((key: string) => key) as unknown as TFunction;
const request = (id: string) => ({
  channelId: 'channel-' + id,
  toolName: 'bash',
  inputs: { command: 'echo ' + id },
  provider: 'codex' as const,
  codexInteractionKey: id,
  dialogToken: 'token-' + id,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sendBridgeEvent).mockReturnValue(true);
});

it('promotes B if A is closed in the same batch that delivered both dialogs', () => {
  const { result } = renderHook(() => useDialogManagement({ t }));
  const first = request('A');
  const second = request('B');
  act(() => {
    result.current.openPermissionDialog(first);
    result.current.openPermissionDialog(second);
    result.current.forceClosePermissionDialog(first.channelId, first.dialogToken);
  });
  expect(result.current.currentPermissionRequest).toBe(second);
});

it('does not allow B when the button for A is clicked before React commits the replacement', () => {
  let dialogs!: ReturnType<typeof useDialogManagement>;
  function Page() {
    dialogs = useDialogManagement({ t });
    return <PermissionDialog isOpen={dialogs.permissionDialogOpen} request={dialogs.currentPermissionRequest}
      onApprove={dialogs.handlePermissionApprove} onSkip={dialogs.handlePermissionSkip}
      onApproveAlways={dialogs.handlePermissionApproveAlways} />;
  }
  render(<Page />);
  const first = request('A');
  const second = request('B');
  act(() => { dialogs.openPermissionDialog(first); });
  const approveA = screen.getByText('permission.allow');
  act(() => {
    dialogs.forceClosePermissionDialog(first.channelId, first.dialogToken);
    dialogs.openPermissionDialog(second);
    fireEvent.click(approveA);
  });
  expect(vi.mocked(sendBridgeEvent).mock.calls.filter(([event]) => event === 'codex_interaction_response')).toEqual([]);
  expect(dialogs.currentPermissionRequest).toBe(second);
  fireEvent.click(screen.getByText('permission.allow'));
  const replies = vi.mocked(sendBridgeEvent).mock.calls.filter(([event]) => event === 'codex_interaction_response');
  expect(replies).toHaveLength(1);
  expect(JSON.parse(replies[0][1]!)).toMatchObject({
    channelId: second.channelId, interactionKey: 'B', dialogToken: second.dialogToken,
  });
});
