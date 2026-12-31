import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { sendBridgeEvent } from '../../utils/bridge';
import ConfirmDialog from '../ConfirmDialog';
import { useRepaintOnOverlayClose } from '../../hooks/useRepaintOnOverlayClose';
import './SshConnectionDialog.css';
import type {
  SshAuthMethod,
  SshConnection,
  SshConnectionForm,
  SshConnectionSaveResult,
  SshConnectionTestResult,
} from '../../types/sshConnection';

const AUTH_METHODS: { id: SshAuthMethod; icon: string }[] = [
  { id: 'defaultKey', icon: 'codicon-key' },
  { id: 'keyFile', icon: 'codicon-file' },
  { id: 'password', icon: 'codicon-lock' },
  { id: 'pem', icon: 'codicon-file-binary' },
];

const FOOTER_ACTIONS_STYLE: React.CSSProperties = { marginLeft: 'auto' };
/** Pixels of the title bar that stay on screen while dragging. */
const DRAG_KEEP_VISIBLE = 48;

/**
 * Keep React events from leaving the dialog. A portal moves the DOM, but React still
 * bubbles events through the component tree, and the chat input box focuses its
 * editor on every click it receives.
 */
const stopPropagation = (e: React.SyntheticEvent) => e.stopPropagation();

type TestState =
  | { status: 'idle' }
  | { status: 'running' }
  | { status: 'ok'; version?: string }
  | { status: 'failed'; error: string };

function toForm(connection?: SshConnection | null): SshConnectionForm {
  return {
    id: connection?.id,
    name: connection?.name ?? '',
    host: connection?.host ?? '',
    port: connection ? String(connection.port) : '22',
    user: connection?.user ?? '',
    remoteDir: connection?.remoteDir ?? '',
    claudeCommand: connection?.claudeCommand ?? 'claude',
    authMethod: connection?.authMethod ?? 'defaultKey',
    keyPath: connection?.keyPath ?? '',
    password: '',
  };
}

function parseJson<T>(json: string): T | null {
  try {
    return JSON.parse(json) as T;
  } catch {
    return null;
  }
}

interface SshConnectionDialogProps {
  isOpen: boolean;
  /** null adds a new connection. */
  connection?: SshConnection | null;
  onClose: () => void;
  onSaved: (connection: SshConnection, isNew: boolean) => void;
  onDelete?: (connection: SshConnection) => void;
}

/**
 * Add or edit an SSH connection: host, user, remote folder and how to sign in.
 * The password is sent once to Java, which keeps it in the IDE's password store.
 */
export function SshConnectionDialog({ isOpen, connection, onClose, onSaved, onDelete }: SshConnectionDialogProps) {
  const { t } = useTranslation();
  const isAdding = !connection;
  const [form, setForm] = useState<SshConnectionForm>(() => toForm(connection));
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [test, setTest] = useState<TestState>({ status: 'idle' });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dialogRef = useRef<HTMLDivElement>(null);
  // Escape belongs to the delete confirmation while it is open.
  const confirmOpenRef = useRef(false);
  confirmOpenRef.current = confirmDelete;
  useRepaintOnOverlayClose(isOpen);

  // Re-initialize whenever the dialog opens or targets another connection.
  const [prevKey, setPrevKey] = useState<{ isOpen: boolean; connection?: SshConnection | null } | null>(null);
  if (prevKey === null || prevKey.isOpen !== isOpen || prevKey.connection !== connection) {
    setPrevKey({ isOpen, connection });
    if (isOpen) {
      setForm(toForm(connection));
      setError('');
      setSaving(false);
      setTest({ status: 'idle' });
      setConfirmDelete(false);
      setOffset({ x: 0, y: 0 });
    }
  }

  /** Drag the dialog by its title bar, keeping the title bar inside the window. */
  const handleDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('button')) return;
    const rect = dialogRef.current?.getBoundingClientRect();
    if (!rect) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const start = offset;
    const minDx = Math.min(0, -rect.left);
    const maxDx = Math.max(0, window.innerWidth - rect.right);
    const minDy = -rect.top;
    const maxDy = Math.max(0, window.innerHeight - rect.top - DRAG_KEEP_VISIBLE);
    const move = (event: PointerEvent) => {
      const dx = Math.min(maxDx, Math.max(minDx, event.clientX - startX));
      const dy = Math.min(maxDy, Math.max(minDy, event.clientY - startY));
      setOffset({ x: start.x + dx, y: start.y + dy });
    };
    const stop = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
  };

  useEffect(() => {
    if (!isOpen) return undefined;
    const previous = {
      saved: window.onSshConnectionSaved,
      tested: window.onSshConnectionTestResult,
      chosen: window.onSshKeyFileChosen,
    };
    window.onSshConnectionSaved = (json: string) => {
      const result = parseJson<SshConnectionSaveResult>(json);
      setSaving(false);
      if (result?.success && result.connection) {
        onSaved(result.connection, isAdding);
      } else {
        setError(result?.error || t('remoteTarget.dialog.saveFailed'));
      }
    };
    window.onSshConnectionTestResult = (json: string) => {
      const result = parseJson<SshConnectionTestResult>(json);
      if (result?.success) {
        setTest({ status: 'ok', version: result.version });
      } else {
        setTest({ status: 'failed', error: result?.error || t('remoteTarget.dialog.testFailed') });
      }
    };
    window.onSshKeyFileChosen = (path: string) => {
      setForm((current) => ({ ...current, keyPath: path }));
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !confirmOpenRef.current) onClose();
    };
    window.addEventListener('keydown', handleEscape);
    return () => {
      window.onSshConnectionSaved = previous.saved;
      window.onSshConnectionTestResult = previous.tested;
      window.onSshKeyFileChosen = previous.chosen;
      window.removeEventListener('keydown', handleEscape);
    };
  }, [isOpen, isAdding, onClose, onSaved, t]);

  const update = useCallback(<K extends keyof SshConnectionForm>(key: K, value: SshConnectionForm[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
    setError('');
    setTest({ status: 'idle' });
  }, []);

  const validate = (): string => {
    if (!form.host.trim()) return t('remoteTarget.dialog.hostRequired');
    if (!form.user.trim()) return t('remoteTarget.dialog.userRequired');
    const port = Number(form.port || '22');
    if (!Number.isInteger(port) || port < 1 || port > 65535) return t('remoteTarget.dialog.portInvalid');
    if (!form.remoteDir.trim()) return t('remoteTarget.dialog.remoteDirRequired');
    if ((form.authMethod === 'keyFile' || form.authMethod === 'pem') && !form.keyPath.trim()) {
      return t('remoteTarget.dialog.keyPathRequired');
    }
    if (form.authMethod === 'password' && !form.password && !connection?.hasPassword) {
      return t('remoteTarget.dialog.passwordRequired');
    }
    return '';
  };

  const payload = () => JSON.stringify({ ...form, port: form.port.trim() || '22' });

  const handleSave = () => {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setSaving(true);
    sendBridgeEvent('save_ssh_connection', payload());
  };

  const handleTest = () => {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setTest({ status: 'running' });
    sendBridgeEvent('test_ssh_connection', payload());
  };

  if (!isOpen) {
    return null;
  }

  const needsKeyPath = form.authMethod === 'keyFile' || form.authMethod === 'pem';

  return createPortal(
    <div
      className="dialog-overlay ssh-connection-overlay"
      onClick={stopPropagation}
      onMouseDown={stopPropagation}
      onPointerDown={stopPropagation}
      onKeyDown={stopPropagation}
      onKeyUp={stopPropagation}
      onInput={stopPropagation}
      onFocus={stopPropagation}
    >
      <div
        ref={dialogRef}
        className="dialog ssh-connection-dialog"
        role="dialog"
        aria-label={isAdding ? t('remoteTarget.dialog.addTitle') : t('remoteTarget.dialog.editTitle')}
        style={{ transform: `translate(${offset.x}px, ${offset.y}px)` }}
      >
        <div className="dialog-header ssh-dialog-drag-handle" onPointerDown={handleDragStart} title={t('remoteTarget.dialog.dragHint')}>
          <h3>{isAdding ? t('remoteTarget.dialog.addTitle') : t('remoteTarget.dialog.editTitle')}</h3>
          <button className="close-btn" onClick={onClose} aria-label={t('common.close')}>
            <span className="codicon codicon-close" />
          </button>
        </div>

        <div className="dialog-body">
          <div className="form-group">
            <label htmlFor="sshName">{t('remoteTarget.dialog.name')}</label>
            <input id="sshName" className="form-input" value={form.name} maxLength={128}
              placeholder={t('remoteTarget.dialog.namePlaceholder')}
              onChange={(e) => update('name', e.target.value)} />
          </div>

          <div className="ssh-form-row">
            <div className="form-group ssh-form-grow">
              <label htmlFor="sshHost">{t('remoteTarget.dialog.host')}<span className="required">*</span></label>
              <input id="sshHost" className="form-input" value={form.host} placeholder="10.0.0.12"
                autoComplete="off" spellCheck={false}
                onChange={(e) => update('host', e.target.value.trim())} />
            </div>
            <div className="form-group ssh-form-port">
              <label htmlFor="sshPort">{t('remoteTarget.dialog.port')}</label>
              <input id="sshPort" className="form-input" value={form.port} inputMode="numeric" maxLength={5}
                onChange={(e) => update('port', e.target.value.replace(/[^0-9]/g, ''))} />
            </div>
          </div>

          <div className="form-group">
            <label htmlFor="sshUser">{t('remoteTarget.dialog.user')}<span className="required">*</span></label>
            <input id="sshUser" className="form-input" value={form.user} placeholder="ubuntu"
              autoComplete="off" spellCheck={false}
              onChange={(e) => update('user', e.target.value.trim())} />
          </div>

          <div className="form-group">
            <label htmlFor="sshRemoteDir">{t('remoteTarget.dialog.remoteDir')}<span className="required">*</span></label>
            <input id="sshRemoteDir" className="form-input" value={form.remoteDir} placeholder="~/projects/my-app"
              spellCheck={false}
              onChange={(e) => update('remoteDir', e.target.value)} />
            <small className="form-hint">{t('remoteTarget.dialog.remoteDirHint')}</small>
          </div>

          <div className="form-group">
            <span className="ssh-form-label">{t('remoteTarget.dialog.auth')}</span>
            <div className="ssh-auth-options" role="radiogroup" aria-label={t('remoteTarget.dialog.auth')}>
              {AUTH_METHODS.map((method) => (
                <label key={method.id} className={`ssh-auth-option${form.authMethod === method.id ? ' selected' : ''}`}>
                  <input type="radio" name="sshAuth" value={method.id} checked={form.authMethod === method.id}
                    data-testid={`ssh-auth-${method.id}`}
                    onChange={() => update('authMethod', method.id)} />
                  <span className={`codicon ${method.icon}`} />
                  <span className="ssh-auth-text">
                    <span>{t(`remoteTarget.auth.${method.id}.label`)}</span>
                    <span className="mode-description">{t(`remoteTarget.auth.${method.id}.description`)}</span>
                  </span>
                </label>
              ))}
            </div>
          </div>

          {needsKeyPath && (
            <div className="form-group">
              <label htmlFor="sshKeyPath">
                {form.authMethod === 'pem' ? t('remoteTarget.dialog.pemPath') : t('remoteTarget.dialog.keyPath')}
                <span className="required">*</span>
              </label>
              <div className="ssh-form-row">
                <input id="sshKeyPath" className="form-input ssh-form-grow" value={form.keyPath} spellCheck={false}
                  placeholder={form.authMethod === 'pem' ? '~/keys/server.pem' : '~/.ssh/id_ed25519'}
                  onChange={(e) => update('keyPath', e.target.value)} />
                <button type="button" className="btn btn-secondary" onClick={() => sendBridgeEvent('choose_ssh_key_file')}>
                  {t('remoteTarget.dialog.browse')}
                </button>
              </div>
            </div>
          )}

          {form.authMethod === 'password' && (
            <div className="form-group">
              <label htmlFor="sshPassword">{t('remoteTarget.dialog.password')}</label>
              <input id="sshPassword" type="password" className="form-input" value={form.password} autoComplete="new-password"
                placeholder={connection?.hasPassword ? t('remoteTarget.dialog.passwordKeep') : ''}
                onChange={(e) => update('password', e.target.value)} />
              <small className="form-hint">{t('remoteTarget.dialog.passwordHint')}</small>
            </div>
          )}

          <div className="form-group">
            <label htmlFor="sshClaudeCommand">{t('remoteTarget.dialog.claudeCommand')}</label>
            <input id="sshClaudeCommand" className="form-input" value={form.claudeCommand} spellCheck={false}
              placeholder="claude"
              onChange={(e) => update('claudeCommand', e.target.value)} />
            <small className="form-hint">{t('remoteTarget.dialog.claudeCommandHint')}</small>
          </div>

          <small className="form-hint">{t('remoteTarget.dialog.envHint')}</small>

          {test.status !== 'idle' && (
            <p className={`ssh-test-result ssh-test-${test.status}`} role="status">
              {test.status === 'running' && (<><span className="codicon codicon-loading codicon-modifier-spin" />{t('remoteTarget.dialog.testing')}</>)}
              {test.status === 'ok' && (<><span className="codicon codicon-pass" />{t('remoteTarget.dialog.testOk', { version: test.version || '' })}</>)}
              {test.status === 'failed' && (<><span className="codicon codicon-error" />{test.error}</>)}
            </p>
          )}
          {error && (
            <p className="form-error" role="alert">
              <span className="codicon codicon-error" />
              {error}
            </p>
          )}
        </div>

        <div className="dialog-footer">
          {!isAdding && onDelete && connection && (
            <button className="btn btn-secondary" onClick={() => setConfirmDelete(true)}>
              <span className="codicon codicon-trash" />
              {t('common.delete')}
            </button>
          )}
          <button className="btn btn-secondary" onClick={handleTest} disabled={test.status === 'running'}>
            <span className="codicon codicon-plug" />
            {t('remoteTarget.dialog.test')}
          </button>
          <div className="footer-actions" style={FOOTER_ACTIONS_STYLE}>
            <button className="btn btn-secondary" onClick={onClose}>
              {t('common.cancel')}
            </button>
            <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
              <span className="codicon codicon-save" />
              {t('common.save')}
            </button>
          </div>
        </div>
      </div>
      {connection && onDelete && (
        <ConfirmDialog
          isOpen={confirmDelete}
          title={t('remoteTarget.settings.deleteTitle')}
          message={t('remoteTarget.settings.deleteMessage', { name: connection.name })}
          confirmText={t('common.delete')}
          cancelText={t('common.cancel')}
          onConfirm={() => {
            setConfirmDelete(false);
            onDelete(connection);
          }}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </div>,
    document.body,
  );
}

export default SshConnectionDialog;
