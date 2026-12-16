import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PermissionsSection from './index';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (_key: string, options?: unknown) => {
    if (typeof options === 'object' && options && 'defaultValue' in options) {
      const value = (options as { defaultValue: string }).defaultValue;
      return value
        .replace('{{source}}', String((options as { source?: unknown }).source ?? ''))
        .replace('{{mode}}', String((options as { mode?: unknown }).mode ?? ''));
    }
    return _key;
  } }),
}));

describe('PermissionsSection', () => {
  it('renders the native read-only range and preserves source metadata', () => {
    const onChange = vi.fn();
    render(
      <PermissionsSection
        codexSandboxMode="read-only"
        codexSandboxSource="user"
        codexSandboxEffective="read-only"
        onCodexSandboxModeChange={onChange}
      />,
    );
    expect((screen.getByDisplayValue('read-only') as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText('Source: user')).toBeTruthy();
    expect(screen.getByText('Desired: read-only · Effective: read-only')).toBeTruthy();
    fireEvent.click(screen.getByDisplayValue('danger-full-access'));
    expect(onChange).toHaveBeenCalledWith('danger-full-access');
  });

  it('never presents the requested range as the effective one', () => {
    render(
      <PermissionsSection
        codexSandboxMode="danger-full-access"
        codexSandboxSource="default"
        onCodexSandboxModeChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Desired: danger-full-access · Effective: not confirmed yet')).toBeTruthy();
  });

  it('surfaces a native desired/effective conflict without changing the selected range', () => {
    render(
      <PermissionsSection
        codexSandboxMode="workspace-write"
        codexSandboxSource="native"
        codexSandboxDesired="danger-full-access"
        codexSandboxEffective="workspace-write"
        codexSandboxConflict
        onCodexSandboxModeChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Source: native')).toBeTruthy();
    expect(screen.getByText('Desired: danger-full-access · Effective: workspace-write')).toBeTruthy();
    expect(screen.getByRole('alert')).toBeTruthy();
    expect((screen.getByDisplayValue('workspace-write') as HTMLInputElement).checked).toBe(true);
  });

  it('aligns desired/effective display and explains read-only enforcement in Suggest Mode', () => {
    render(
      <PermissionsSection
        codexSandboxMode="workspace-write"
        codexSandboxSource="default"
        codexSandboxDesired="read-only"
        codexSandboxEffective="read-only"
        codexSuggestModeEnforced
        onCodexSandboxModeChange={vi.fn()}
      />,
    );

    expect(screen.getByText('Desired: read-only · Effective: read-only')).toBeTruthy();
    expect(screen.getByText(
      'Suggest Mode uses read-only access and asks before file edits. Your saved choice (workspace-write) may change when you switch modes.',
    )).toBeTruthy();
    expect((screen.getByDisplayValue('workspace-write') as HTMLInputElement).checked).toBe(true);
  });
});
