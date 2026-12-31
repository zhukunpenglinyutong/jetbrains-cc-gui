import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SshConnectionsSection from '.';
import { remoteTargetsStore } from '../../sshConnections/remoteTargetsStore';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const CONNECTIONS = [
  { id: 'dev', name: 'Dev box', host: '10.42.236.178', port: 22, user: 'ubuntu', remoteDir: '~/mui', claudeCommand: 'claude', authMethod: 'defaultKey' },
  { id: 'aws', name: 'AWS', host: 'ec2.example.com', port: 2222, user: 'ec2-user', remoteDir: '/srv', claudeCommand: 'claude', authMethod: 'pem', keyPath: '~/keys/aws.pem' },
];

describe('SshConnectionsSection', () => {
  let sent: string[];

  beforeEach(() => {
    sent = [];
    window.sendToJava = vi.fn((message: string) => { sent.push(message); });
    remoteTargetsStore.reset();
  });

  afterEach(() => remoteTargetsStore.reset());

  it('lists every saved connection', () => {
    render(<SshConnectionsSection />);
    expect(sent).toContain('get_ssh_connections:');
    act(() => window.updateRemoteTargets?.(JSON.stringify({ connections: CONNECTIONS, selectedId: 'aws', locked: false })));

    expect(screen.getByTestId('ssh-settings-row-dev').textContent).toContain('ubuntu@10.42.236.178 · ~/mui');
    const aws = screen.getByTestId('ssh-settings-row-aws').textContent;
    expect(aws).toContain('ec2-user@ec2.example.com:2222');
    expect(aws).toContain('~/keys/aws.pem');
    expect(aws).toContain('remoteTarget.settings.inUse');
  });

  it('shows an empty state with an add action', () => {
    render(<SshConnectionsSection />);
    expect(screen.getByText('remoteTarget.settings.empty')).toBeTruthy();
    fireEvent.click(screen.getByTestId('ssh-settings-add'));
    expect(screen.getByRole('dialog').getAttribute('aria-label')).toBe('remoteTarget.dialog.addTitle');
  });

  it('edits a connection in the shared dialog', () => {
    render(<SshConnectionsSection />);
    act(() => window.updateRemoteTargets?.(JSON.stringify({ connections: CONNECTIONS, selectedId: '', locked: false })));
    fireEvent.click(screen.getByTestId('ssh-settings-edit-aws'));
    expect((screen.getByLabelText(/remoteTarget.dialog.host/) as HTMLInputElement).value).toBe('ec2.example.com');
    expect((screen.getByLabelText(/remoteTarget.dialog.pemPath/) as HTMLInputElement).value).toBe('~/keys/aws.pem');
  });

  it('deletes a connection only after confirmation', () => {
    render(<SshConnectionsSection />);
    act(() => window.updateRemoteTargets?.(JSON.stringify({ connections: CONNECTIONS, selectedId: '', locked: false })));
    fireEvent.click(screen.getByTestId('ssh-settings-delete-dev'));
    expect(sent.some((m) => m.startsWith('delete_ssh_connection'))).toBe(false);
    const buttons = screen.getAllByText('common.delete');
    fireEvent.click(buttons[buttons.length - 1]);
    expect(sent).toContain('delete_ssh_connection:dev');
  });
});
