import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SshConnectionDialog } from './SshConnectionDialog';
import type { SshConnection } from '../../types/sshConnection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => (options?.version !== undefined ? `${key}:${options.version}` : key),
  }),
}));

const PASSWORD_CONNECTION: SshConnection = {
  id: 'pw',
  name: 'Lab',
  host: 'lab.example.com',
  port: 2222,
  user: 'root',
  remoteDir: '/opt/work',
  claudeCommand: 'claude',
  authMethod: 'password',
  hasPassword: true,
};

function lastPayload(sent: string[], type: string) {
  const message = [...sent].reverse().find((m) => m.startsWith(`${type}:`));
  return message ? JSON.parse(message.slice(type.length + 1)) : null;
}

function fillRequired() {
  fireEvent.change(screen.getByLabelText(/remoteTarget.dialog.host/), { target: { value: '10.42.236.178' } });
  fireEvent.change(screen.getByLabelText(/remoteTarget.dialog.user/), { target: { value: 'ubuntu' } });
  fireEvent.change(screen.getByLabelText(/remoteTarget.dialog.remoteDir/), { target: { value: '~/mui' } });
}

describe('SshConnectionDialog', () => {
  let sent: string[];

  beforeEach(() => {
    sent = [];
    window.sendToJava = vi.fn((message: string) => { sent.push(message); });
  });

  it('defaults to the ~/.ssh/id_rsa key on port 22 running claude', () => {
    render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    fillRequired();
    fireEvent.click(screen.getByText('common.save'));

    expect(lastPayload(sent, 'save_ssh_connection')).toMatchObject({
      host: '10.42.236.178', user: 'ubuntu', remoteDir: '~/mui', port: '22', authMethod: 'defaultKey', claudeCommand: 'claude',
    });
  });

  it('requires host, user and remote folder before saving', () => {
    render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(screen.getByText('common.save'));
    expect(screen.getByRole('alert').textContent).toContain('remoteTarget.dialog.hostRequired');
    expect(sent.some((m) => m.startsWith('save_ssh_connection'))).toBe(false);
  });

  it('asks for the key path with the PEM method and fills it from Browse', () => {
    render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    fillRequired();
    fireEvent.click(screen.getByTestId('ssh-auth-pem'));
    fireEvent.click(screen.getByText('common.save'));
    expect(screen.getByRole('alert').textContent).toContain('remoteTarget.dialog.keyPathRequired');

    fireEvent.click(screen.getByText('remoteTarget.dialog.browse'));
    expect(sent).toContain('choose_ssh_key_file:');
    act(() => {
      window.onSshKeyFileChosen?.('/Users/me/keys/aws.pem');
    });
    fireEvent.click(screen.getByText('common.save'));
    expect(lastPayload(sent, 'save_ssh_connection')).toMatchObject({ authMethod: 'pem', keyPath: '/Users/me/keys/aws.pem' });
  });

  it('requires a password for a new password connection', () => {
    render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    fillRequired();
    fireEvent.click(screen.getByTestId('ssh-auth-password'));
    fireEvent.click(screen.getByText('common.save'));
    expect(screen.getByRole('alert').textContent).toContain('remoteTarget.dialog.passwordRequired');

    fireEvent.change(screen.getByLabelText('remoteTarget.dialog.password'), { target: { value: 'hunter2' } });
    fireEvent.click(screen.getByText('common.save'));
    expect(lastPayload(sent, 'save_ssh_connection')).toMatchObject({ authMethod: 'password', password: 'hunter2' });
  });

  it('keeps a stored password when editing with an empty field', () => {
    render(<SshConnectionDialog isOpen connection={PASSWORD_CONNECTION} onClose={vi.fn()} onSaved={vi.fn()} />);
    const password = screen.getByLabelText('remoteTarget.dialog.password') as HTMLInputElement;
    expect(password.value).toBe('');
    expect(password.placeholder).toBe('remoteTarget.dialog.passwordKeep');
    fireEvent.click(screen.getByText('common.save'));
    expect(lastPayload(sent, 'save_ssh_connection')).toMatchObject({ id: 'pw', port: '2222', password: '' });
  });

  it('shows the connection test result', () => {
    render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    fillRequired();
    fireEvent.click(screen.getByText('remoteTarget.dialog.test'));
    expect(lastPayload(sent, 'test_ssh_connection')).toMatchObject({ host: '10.42.236.178' });
    expect(screen.getByRole('status').textContent).toContain('remoteTarget.dialog.testing');

    act(() => {
      window.onSshConnectionTestResult?.(JSON.stringify({ success: false, error: 'ubuntu@10.42.236.178: authentication failed.' }));
    });
    expect(screen.getByRole('status').textContent).toContain('authentication failed');

    fireEvent.click(screen.getByText('remoteTarget.dialog.test'));
    act(() => {
      window.onSshConnectionTestResult?.(JSON.stringify({ success: true, version: '2.1.299' }));
    });
    expect(screen.getByRole('status').textContent).toContain('remoteTarget.dialog.testOk:2.1.299');
  });

  it('shows a save error from Java and stays open', () => {
    const onSaved = vi.fn();
    render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={onSaved} />);
    fillRequired();
    fireEvent.click(screen.getByText('common.save'));
    act(() => {
      window.onSshConnectionSaved?.(JSON.stringify({ success: false, error: 'Enter a valid host name or IP address.' }));
    });
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Enter a valid host name');
  });

  it('offers Delete only when editing, after a confirmation', () => {
    const onDelete = vi.fn();
    const { rerender } = render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} onDelete={onDelete} />);
    expect(screen.queryByText('common.delete')).toBeNull();
    rerender(<SshConnectionDialog isOpen connection={PASSWORD_CONNECTION} onClose={vi.fn()} onSaved={vi.fn()} onDelete={onDelete} />);
    fireEvent.click(screen.getByText('common.delete'));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByText('remoteTarget.settings.deleteTitle')).toBeTruthy();
    const buttons = screen.getAllByText('common.delete');
    fireEvent.click(buttons[buttons.length - 1]);
    expect(onDelete).toHaveBeenCalledWith(PASSWORD_CONNECTION);
  });

  it('starts with port 22', () => {
    render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    expect((screen.getByLabelText('remoteTarget.dialog.port') as HTMLInputElement).value).toBe('22');
  });

  it('renders on <body> and keeps clicks and keys away from its parents', () => {
    // The chat input box focuses its editor on every click it receives (focus theft bug).
    const parentClick = vi.fn();
    const parentKey = vi.fn();
    const { container } = render(
      <div onClick={parentClick} onMouseDown={parentClick} onKeyDown={parentKey}>
        <SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} />
      </div>,
    );
    const host = screen.getByLabelText(/remoteTarget.dialog.host/);
    expect(container.contains(host)).toBe(false);
    expect(document.body.contains(host)).toBe(true);

    fireEvent.mouseDown(host);
    fireEvent.click(host);
    fireEvent.keyDown(host, { key: 'a' });
    expect(parentClick).not.toHaveBeenCalled();
    expect(parentKey).not.toHaveBeenCalled();
  });

  it('moves when its title bar is dragged', () => {
    render(<SshConnectionDialog isOpen onClose={vi.fn()} onSaved={vi.fn()} />);
    const dialog = screen.getByRole('dialog');
    dialog.getBoundingClientRect = () => ({ left: 100, top: 100, right: 500, bottom: 600, width: 400, height: 500, x: 100, y: 100, toJSON: () => ({}) });
    const handle = dialog.querySelector('.ssh-dialog-drag-handle') as HTMLElement;
    fireEvent.pointerDown(handle, { button: 0, clientX: 200, clientY: 120 });
    act(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 230, clientY: 160 }));
      window.dispatchEvent(new MouseEvent('pointerup'));
    });
    expect(dialog.style.transform).toBe('translate(30px, 40px)');
  });
});
