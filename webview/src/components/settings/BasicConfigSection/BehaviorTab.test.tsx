import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import BehaviorTab from './BehaviorTab';
import { BRIDGE_READY_EVENT } from '../../../utils/bridgeStartup';
import {
  MAX_PERMISSION_DIALOG_TIMEOUT_SECONDS,
  MIN_PERMISSION_DIALOG_TIMEOUT_SECONDS,
} from '../../../utils/permissionDialogTimeout';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

function renderBehaviorTab(overrides: Partial<ComponentProps<typeof BehaviorTab>> = {}) {
  const props = {
    streamingEnabled: true,
    onStreamingEnabledChange: vi.fn(),
    codexSandboxMode: 'workspace-write',
    onCodexSandboxModeChange: vi.fn(),
    sendShortcut: 'enter' as const,
    onSendShortcutChange: vi.fn(),
    autoOpenFileEnabled: false,
    onAutoOpenFileEnabledChange: vi.fn(),
    commitGenerationEnabled: true,
    onCommitGenerationEnabledChange: vi.fn(),
    aiTitleGenerationEnabled: true,
    onAiTitleGenerationEnabledChange: vi.fn(),
    taskCompletionNotificationEnabled: false,
    onTaskCompletionNotificationEnabledChange: vi.fn(),
    askUserQuestionNotificationEnabled: false,
    onAskUserQuestionNotificationEnabledChange: vi.fn(),
    detailedOutputEnabled: false,
    onDetailedOutputEnabledChange: vi.fn(),
    systemNotificationOnlyWhenUnfocused: false,
    onSystemNotificationOnlyWhenUnfocusedChange: vi.fn(),
    askUserQuestionSoundNotificationEnabled: false,
    onAskUserQuestionSoundNotificationEnabledChange: vi.fn(),
    permissionDialogTimeoutSeconds: 300,
    onPermissionDialogTimeoutChange: vi.fn(),
    ...overrides,
  };

  render(<BehaviorTab {...props} />);
  return props;
}

describe('BehaviorTab selection toolbar', () => {
  afterEach(() => { delete window.sendToJava; });

  it('reads the project choice, sends changes and follows the IDE menu without writing back', () => {
    window.sendToJava = vi.fn();
    const { unmount } = render(<BehaviorTab />);
    const toggle = screen.getByRole('checkbox', { name: 'preview.selectionToolbar.name' }) as HTMLInputElement;
    expect(window.sendToJava).toHaveBeenCalledWith('get_selection_floating_toolbar:');
    expect(toggle.disabled).toBe(true);
    act(() => window.onSelectionFloatingToolbarChanged!(false));
    expect(toggle.checked).toBe(false);
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    expect(window.sendToJava).toHaveBeenLastCalledWith('set_selection_floating_toolbar:true');

    act(() => window.onSelectionFloatingToolbarChanged!(true));
    expect(toggle.checked).toBe(true);
    fireEvent.click(toggle);
    expect(window.sendToJava).toHaveBeenLastCalledWith('set_selection_floating_toolbar:false');
    vi.mocked(window.sendToJava).mockClear();
    act(() => window.onSelectionFloatingToolbarChanged!(false));
    expect(toggle.checked).toBe(false);
    act(() => window.onSelectionFloatingToolbarChanged!(true));
    expect(toggle.checked).toBe(true);
    expect(window.sendToJava).not.toHaveBeenCalled();
    unmount();
    expect(window.onSelectionFloatingToolbarChanged).toBeUndefined();
  });

  it('loads when the bridge arrives late and retains the IDE value if a write fails', () => {
    const { unmount } = render(<BehaviorTab />);
    window.sendToJava = vi.fn();
    window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
    expect(window.sendToJava).toHaveBeenCalledWith('get_selection_floating_toolbar:');
    act(() => window.onSelectionFloatingToolbarChanged!(true));
    const toggle = screen.getByRole('checkbox', { name: 'preview.selectionToolbar.name' }) as HTMLInputElement;
    window.sendToJava = vi.fn(() => false);
    fireEvent.click(toggle);
    expect(toggle.checked).toBe(true);
    unmount();
    vi.mocked(window.sendToJava).mockClear();
    window.dispatchEvent(new Event(BRIDGE_READY_EVENT));
    expect(window.sendToJava).not.toHaveBeenCalled();
  });

  it('retries a refused initial read once without polling the IDE', () => {
    vi.useFakeTimers();
    try {
      const reads = vi.fn(() => false);
      window.sendToJava = message => message === 'get_selection_floating_toolbar:' ? reads() : true;
      render(<BehaviorTab />);
      expect(reads).toHaveBeenCalledTimes(1);
      act(() => { vi.advanceTimersByTime(2000); });
      expect(reads).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('BehaviorTab ask user question notification toggle', () => {
  it('renders unchecked by default and fires the change callback with true on click', () => {
    const onAskUserQuestionNotificationEnabledChange = vi.fn();
    renderBehaviorTab({ onAskUserQuestionNotificationEnabledChange });

    const checkbox = screen.getByRole('checkbox', {
      name: /preview.ask.name/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(onAskUserQuestionNotificationEnabledChange).toHaveBeenCalledWith(true);
  });

  it('renders checked when enabled and fires the change callback with false on click', () => {
    const onAskUserQuestionNotificationEnabledChange = vi.fn();
    renderBehaviorTab({
      askUserQuestionNotificationEnabled: true,
      onAskUserQuestionNotificationEnabledChange,
    });

    const checkbox = screen.getByRole('checkbox', {
      name: /preview.ask.name/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    expect(onAskUserQuestionNotificationEnabledChange).toHaveBeenCalledWith(false);
  });
});

describe('BehaviorTab detailed output toggle', () => {
  it('renders unchecked by default and fires the change callback with true on click', () => {
    const onDetailedOutputEnabledChange = vi.fn();
    renderBehaviorTab({ onDetailedOutputEnabledChange });

    const checkbox = screen.getByRole('checkbox', {
      name: /preview.usage.name/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(onDetailedOutputEnabledChange).toHaveBeenCalledWith(true);
  });

  it('renders checked when enabled and fires the change callback with false on click', () => {
    const onDetailedOutputEnabledChange = vi.fn();
    renderBehaviorTab({
      detailedOutputEnabled: true,
      onDetailedOutputEnabledChange,
    });

    const checkbox = screen.getByRole('checkbox', {
      name: /preview.usage.name/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    expect(onDetailedOutputEnabledChange).toHaveBeenCalledWith(false);
  });
});

describe('BehaviorTab batch command collapse toggle', () => {
  it('defaults to off and allows enabling collapsed groups', () => {
    const onBashGroupCollapsedByDefaultChange = vi.fn();
    renderBehaviorTab({ onBashGroupCollapsedByDefaultChange });

    const checkbox = screen.getByRole('checkbox', {
      name: 'preview.tools.name',
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(onBashGroupCollapsedByDefaultChange).toHaveBeenCalledWith(true);
  });

  it('reflects the saved preference and allows restoring expanded groups', () => {
    const onBashGroupCollapsedByDefaultChange = vi.fn();
    renderBehaviorTab({
      bashGroupCollapsedByDefault: true,
      onBashGroupCollapsedByDefaultChange,
    });

    const checkbox = screen.getByRole('checkbox', {
      name: 'preview.tools.name',
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    expect(onBashGroupCollapsedByDefaultChange).toHaveBeenCalledWith(false);
  });
});

describe('BehaviorTab batch edit collapse toggle', () => {
  it('defaults to off and changes independently of command and diff settings', () => {
    const onEditGroupCollapsedByDefaultChange = vi.fn();
    const onBashGroupCollapsedByDefaultChange = vi.fn();
    const onDiffExpandedByDefaultChange = vi.fn();
    renderBehaviorTab({
      onEditGroupCollapsedByDefaultChange,
      onBashGroupCollapsedByDefaultChange,
      onDiffExpandedByDefaultChange,
    });

    const checkbox = screen.getByRole('checkbox', {
      name: 'preview.batch.name',
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(onEditGroupCollapsedByDefaultChange).toHaveBeenCalledWith(true);
    expect(onBashGroupCollapsedByDefaultChange).not.toHaveBeenCalled();
    expect(onDiffExpandedByDefaultChange).not.toHaveBeenCalled();
  });

  it('reflects the saved preference and allows restoring expanded file lists', () => {
    const onEditGroupCollapsedByDefaultChange = vi.fn();
    renderBehaviorTab({ editGroupCollapsedByDefault: true, onEditGroupCollapsedByDefaultChange });

    const checkbox = screen.getByRole('checkbox', {
      name: 'preview.batch.name',
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    expect(onEditGroupCollapsedByDefaultChange).toHaveBeenCalledWith(false);
  });
});

describe('BehaviorTab expand tool groups toggle', () => {
  it('defaults to off and enables expanding every group', () => {
    const onToolActivityExpandedByDefaultChange = vi.fn();
    renderBehaviorTab({ onToolActivityExpandedByDefaultChange });

    const checkbox = screen.getByRole('checkbox', {
      name: 'preview.expand.name',
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);
    expect(onToolActivityExpandedByDefaultChange).toHaveBeenCalledWith(true);
  });

  it('reflects the saved preference and allows restoring follow-latest behavior', () => {
    const onToolActivityExpandedByDefaultChange = vi.fn();
    renderBehaviorTab({
      toolActivityExpandedByDefault: true,
      onToolActivityExpandedByDefaultChange,
    });

    const checkbox = screen.getByRole('checkbox', {
      name: 'preview.expand.name',
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(true);

    fireEvent.click(checkbox);
    expect(onToolActivityExpandedByDefaultChange).toHaveBeenCalledWith(false);
  });
});

describe('BehaviorTab ask user question sound notification toggle', () => {
  it('fires the sound callback independently from the visual notification callback', () => {
    const onAskUserQuestionNotificationEnabledChange = vi.fn();
    const onAskUserQuestionSoundNotificationEnabledChange = vi.fn();
    renderBehaviorTab({
      onAskUserQuestionNotificationEnabledChange,
      onAskUserQuestionSoundNotificationEnabledChange,
    });

    const checkbox = screen.getByRole('checkbox', {
      name: /preview.askSound.name/i,
    }) as HTMLInputElement;

    fireEvent.click(checkbox);

    expect(onAskUserQuestionSoundNotificationEnabledChange).toHaveBeenCalledWith(true);
    expect(onAskUserQuestionNotificationEnabledChange).not.toHaveBeenCalled();
  });

  it('shows shared sound settings when only ask user question sound is enabled', () => {
    renderBehaviorTab({
      soundNotificationEnabled: false,
      askUserQuestionSoundNotificationEnabled: true,
    });

    expect(screen.getByText('settings.basic.soundNotification.selectSound')).toBeTruthy();
  });
});

describe('BehaviorTab system notification focus gate toggle', () => {
  it('fires the focus gate callback when clicked', () => {
    const onSystemNotificationOnlyWhenUnfocusedChange = vi.fn();
    renderBehaviorTab({
      taskCompletionNotificationEnabled: true,
      onSystemNotificationOnlyWhenUnfocusedChange,
    });

    const checkbox = screen.getByRole('checkbox', {
      name: /preview.focus.name/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    fireEvent.click(checkbox);

    expect(onSystemNotificationOnlyWhenUnfocusedChange).toHaveBeenCalledWith(true);
  });

  it('can be configured before enabling notifications', () => {
    renderBehaviorTab({
      taskCompletionNotificationEnabled: false,
      askUserQuestionNotificationEnabled: false,
    });

    expect(screen.getByRole('checkbox', { name: 'preview.focus.name' })).toBeTruthy();
  });

  it('is shown when only ask user question system notification is enabled', () => {
    renderBehaviorTab({
      taskCompletionNotificationEnabled: false,
      askUserQuestionNotificationEnabled: true,
    });

    expect(screen.getByRole('checkbox', { name: 'preview.focus.name' })).toBeTruthy();
  });
});

describe('BehaviorTab permission dialog timeout', () => {
  it('exposes the timeout number input with an accessible label', () => {
    renderBehaviorTab();

    expect(
      screen.getByRole('spinbutton', { name: /settings.basic.permissionDialogTimeout.label/i }),
    ).toBeTruthy();
  });

  it('exposes native HTML5 min/max attributes that mirror the clamp constants', () => {
    // The native min/max attributes give browsers a chance to flag out-of-range values
    // before our onBlur/Enter clamp runs. They MUST stay in lockstep with the JS clamp,
    // otherwise the browser hint disagrees with what we accept on submission.
    renderBehaviorTab();

    const input = screen.getByRole('spinbutton', {
      name: /settings.basic.permissionDialogTimeout.label/i,
    });

    expect(input.getAttribute('min')).toBe(String(MIN_PERMISSION_DIALOG_TIMEOUT_SECONDS));
    expect(input.getAttribute('max')).toBe(String(MAX_PERMISSION_DIALOG_TIMEOUT_SECONDS));
  });

  it('does not write unchanged timeouts when focus moves to a preview', () => {
    const onPermissionDialogTimeoutChange = vi.fn();
    const onHistoryLoadTimeoutChange = vi.fn();
    renderBehaviorTab({ onPermissionDialogTimeoutChange, onHistoryLoadTimeoutChange });
    for (const input of screen.getAllByRole('spinbutton')) fireEvent.blur(input);
    expect(onPermissionDialogTimeoutChange).not.toHaveBeenCalled();
    expect(onHistoryLoadTimeoutChange).not.toHaveBeenCalled();
  });

  it('clamps low values on blur', () => {
    const onPermissionDialogTimeoutChange = vi.fn();
    renderBehaviorTab({ onPermissionDialogTimeoutChange });

    const input = screen.getByRole('spinbutton', { name: /settings.basic.permissionDialogTimeout.label/i });
    fireEvent.change(input, { target: { value: '1' } });
    fireEvent.blur(input);

    expect(onPermissionDialogTimeoutChange).toHaveBeenCalledWith(30);
  });

  it('clamps high values on Enter', () => {
    const onPermissionDialogTimeoutChange = vi.fn();
    renderBehaviorTab({ onPermissionDialogTimeoutChange });

    const input = screen.getByRole('spinbutton', { name: /settings.basic.permissionDialogTimeout.label/i });
    fireEvent.change(input, { target: { value: '99999' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onPermissionDialogTimeoutChange).toHaveBeenCalledWith(3600);
  });
});


describe('BehaviorTab Git repository history matching', () => {
  it('defaults to disabled and lets the user enable repository-name matching', () => {
    const onSessionGitRepositoryMatchingEnabledChange = vi.fn();
    renderBehaviorTab({ onSessionGitRepositoryMatchingEnabledChange });
    const toggle = screen.getByRole('checkbox', { name: 'preview.repo.name' });
    expect((toggle as HTMLInputElement).checked).toBe(false);
    fireEvent.click(toggle);
    expect(onSessionGitRepositoryMatchingEnabledChange).toHaveBeenCalledWith(true);
  });

  it('reflects a saved enabled preference and allows disabling it', () => {
    const onSessionGitRepositoryMatchingEnabledChange = vi.fn();
    renderBehaviorTab({ sessionGitRepositoryMatchingEnabled: true, onSessionGitRepositoryMatchingEnabledChange });
    const toggle = screen.getByRole('checkbox', { name: 'preview.repo.name' });
    expect((toggle as HTMLInputElement).checked).toBe(true);
    fireEvent.click(toggle);
    expect(onSessionGitRepositoryMatchingEnabledChange).toHaveBeenCalledWith(false);
  });
});
