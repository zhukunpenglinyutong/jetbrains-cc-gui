import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog from '../../ConfirmDialog';
import { SshConnectionDialog } from '../../sshConnections/SshConnectionDialog';
import { remoteTargetsStore } from '../../sshConnections/remoteTargetsStore';
import type { SshConnection } from '../../../types/sshConnection';
import styles from './style.module.less';

/** `user@host:port`, with the port only when it is not 22. */
function address(connection: SshConnection): string {
  const port = connection.port && connection.port !== 22 ? `:${connection.port}` : '';
  return `${connection.user}@${connection.host}${port}`;
}

/**
 * Settings > SSH connections: every saved connection that a Claude session can run on,
 * with add, edit (including Test connection) and delete. The same list feeds the
 * "Runs on" picker in the chat toolbar.
 */
export default function SshConnectionsSection() {
  const { t } = useTranslation();
  const state = useSyncExternalStore(remoteTargetsStore.subscribe, remoteTargetsStore.getSnapshot);
  const [dialog, setDialog] = useState<{ open: boolean; connection: SshConnection | null }>({ open: false, connection: null });
  const [pendingDelete, setPendingDelete] = useState<SshConnection | null>(null);

  useEffect(() => {
    remoteTargetsStore.refresh();
  }, []);

  const closeDialog = useCallback(() => setDialog({ open: false, connection: null }), []);
  const handleSaved = useCallback(() => setDialog({ open: false, connection: null }), []);
  const handleDialogDelete = useCallback((connection: SshConnection) => {
    setDialog({ open: false, connection: null });
    remoteTargetsStore.remove(connection.id);
  }, []);

  return (
    <div className={styles.container}>
      <div className={styles.header}>
        <div>
          <h3 className={styles.title}>{t('remoteTarget.settings.title')}</h3>
          <p className={styles.description}>{t('remoteTarget.settings.description')}</p>
        </div>
        <button className={styles.addButton} onClick={() => setDialog({ open: true, connection: null })} data-testid="ssh-settings-add">
          <span className="codicon codicon-add" />
          {t('remoteTarget.add')}
        </button>
      </div>

      {state.connections.length === 0 ? (
        <div className={styles.emptyState}>
          <span>{t('remoteTarget.settings.empty')}</span>
          <button className={styles.createLink} onClick={() => setDialog({ open: true, connection: null })}>
            {t('remoteTarget.add')}
          </button>
        </div>
      ) : (
        <div className={styles.list}>
          {state.connections.map((connection) => (
            <div key={connection.id} className={styles.card} data-testid={`ssh-settings-row-${connection.id}`}>
              <div className={styles.icon}>
                <span className="codicon codicon-terminal" />
              </div>
              <div className={styles.info}>
                <div className={styles.name}>
                  {connection.name}
                  {connection.id === state.selectedId && (
                    <span className={styles.badge}>{t('remoteTarget.settings.inUse')}</span>
                  )}
                </div>
                <div className={styles.detail} title={`${address(connection)} · ${connection.remoteDir}`}>
                  {address(connection)} · {connection.remoteDir}
                </div>
                <div className={styles.detail}>
                  {t(`remoteTarget.auth.${connection.authMethod}.label`)}
                  {connection.keyPath ? ` · ${connection.keyPath}` : ''}
                  {connection.authMethod === 'password' && connection.hasPassword === false
                    ? ` · ${t('remoteTarget.settings.passwordMissing')}` : ''}
                </div>
              </div>
              <div className={styles.actions}>
                <button className={styles.iconButton} title={t('remoteTarget.edit')} aria-label={t('remoteTarget.edit')}
                  data-testid={`ssh-settings-edit-${connection.id}`}
                  onClick={() => setDialog({ open: true, connection })}>
                  <span className="codicon codicon-edit" />
                </button>
                <button className={`${styles.iconButton} ${styles.danger}`} title={t('common.delete')} aria-label={t('common.delete')}
                  data-testid={`ssh-settings-delete-${connection.id}`}
                  onClick={() => setPendingDelete(connection)}>
                  <span className="codicon codicon-trash" />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <SshConnectionDialog
        isOpen={dialog.open}
        connection={dialog.connection}
        onClose={closeDialog}
        onSaved={handleSaved}
        onDelete={handleDialogDelete}
      />
      <ConfirmDialog
        isOpen={pendingDelete !== null}
        title={t('remoteTarget.settings.deleteTitle')}
        message={t('remoteTarget.settings.deleteMessage', { name: pendingDelete?.name ?? '' })}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        onConfirm={() => {
          if (pendingDelete) remoteTargetsStore.remove(pendingDelete.id);
          setPendingDelete(null);
        }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
