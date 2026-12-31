import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunTargetSelect } from './RunTargetSelect';
import { remoteTargetsStore } from '../../sshConnections/remoteTargetsStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => (options?.target ? `${key}:${options.target}` : key),
  }),
}));

const DEV = {
  id: 'dev',
  name: 'Dev box',
  host: '10.42.236.178',
  port: 22,
  user: 'ubuntu',
  remoteDir: '~/mui',
  claudeCommand: 'claude',
  authMethod: 'defaultKey' as const,
};

function push(state: object) {
  act(() => {
    window.updateRemoteTargets?.(JSON.stringify(state));
  });
}

describe('RunTargetSelect', () => {
  let sent: string[];

  beforeEach(() => {
    sent = [];
    window.sendToJava = vi.fn((message: string) => { sent.push(message); });
    remoteTargetsStore.reset();
  });

  afterEach(() => {
    remoteTargetsStore.reset();
  });

  it('asks Java for the connections on mount and shows Local by default', () => {
    render(<RunTargetSelect />);
    expect(sent).toContain('get_ssh_connections:');
    expect(screen.getByTestId('run-target-button').textContent).toContain('remoteTarget.local');
  });

  it('shows the selected SSH connection on the button', () => {
    render(<RunTargetSelect />);
    push({ connections: [DEV], selectedId: 'dev', locked: false });
    const button = screen.getByTestId('run-target-button');
    expect(button.textContent).toContain('Dev box');
    expect(button.className).toContain('run-target-remote');
    expect(button.getAttribute('title')).toContain('ubuntu@10.42.236.178');
  });

  it('selects a connection and goes back to local', () => {
    render(<RunTargetSelect />);
    push({ connections: [DEV], selectedId: '', locked: false });

    fireEvent.click(screen.getByTestId('run-target-button'));
    fireEvent.click(screen.getByTestId('run-target-option-dev'));
    expect(sent).toContain('set_remote_target:dev');

    push({ connections: [DEV], selectedId: 'dev', locked: false });
    fireEvent.click(screen.getByTestId('run-target-button'));
    fireEvent.click(screen.getByTestId('run-target-option-local'));
    expect(sent).toContain('set_remote_target:');
  });

  it('keeps the machine once the session started', () => {
    render(<RunTargetSelect />);
    push({ connections: [DEV], selectedId: 'dev', locked: true });

    fireEvent.click(screen.getByTestId('run-target-button'));
    expect(screen.getByTestId('run-target-locked')).toBeTruthy();
    fireEvent.click(screen.getByTestId('run-target-option-local'));
    expect(sent.filter((message) => message.startsWith('set_remote_target'))).toEqual([]);
  });

  it('flags a deleted connection instead of pretending to run locally', () => {
    render(<RunTargetSelect />);
    push({ connections: [], selectedId: 'gone', locked: true });
    expect(screen.getByTestId('run-target-button').textContent).toContain('remoteTarget.missing');
  });

  it('opens the dialog to add and to edit a connection', () => {
    render(<RunTargetSelect />);
    push({ connections: [DEV], selectedId: '', locked: false });

    fireEvent.click(screen.getByTestId('run-target-button'));
    fireEvent.click(screen.getByTestId('run-target-add'));
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('remoteTarget.dialog.addTitle');
    fireEvent.click(screen.getByText('common.cancel'));

    fireEvent.click(screen.getByTestId('run-target-button'));
    fireEvent.click(screen.getByTestId('run-target-edit-dev'));
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('remoteTarget.dialog.editTitle');
    expect((screen.getByLabelText(/remoteTarget.dialog.host/) as HTMLInputElement).value).toBe('10.42.236.178');
    // Editing does not change the session's machine.
    expect(sent.filter((message) => message.startsWith('set_remote_target'))).toEqual([]);
  });

  it('selects a newly added connection after Java saved it', () => {
    render(<RunTargetSelect />);
    fireEvent.click(screen.getByTestId('run-target-button'));
    fireEvent.click(screen.getByTestId('run-target-add'));

    fireEvent.change(screen.getByLabelText(/remoteTarget.dialog.host/), { target: { value: '10.0.0.5' } });
    fireEvent.change(screen.getByLabelText(/remoteTarget.dialog.user/), { target: { value: 'ubuntu' } });
    fireEvent.change(screen.getByLabelText(/remoteTarget.dialog.remoteDir/), { target: { value: '/srv/app' } });
    fireEvent.click(screen.getByText('common.save'));
    expect(sent.some((message) => message.startsWith('save_ssh_connection:'))).toBe(true);

    act(() => {
      window.onSshConnectionSaved?.(JSON.stringify({ success: true, connection: { ...DEV, id: 'new-id' } }));
    });
    expect(sent).toContain('set_remote_target:new-id');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
