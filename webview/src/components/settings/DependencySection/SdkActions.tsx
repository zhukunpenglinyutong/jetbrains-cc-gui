import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Menu } from '@base-ui/react/menu';
import Copy from 'kubai-icons-react/line/icons/copy';
import More from 'kubai-icons-react/line/icons/more-horizontal';
import Terminal from 'kubai-icons-react/line/icons/square-terminal';
import Trash from 'kubai-icons-react/line/icons/trash';
import ConfirmDialog from '../../ConfirmDialog';
import VersionSelect from './VersionSelect';
import type { VersionAction } from './versioning';
import styles from './style.module.less';

interface SdkActionsProps {
  name: string;
  current?: string;
  target?: string;
  stable?: string;
  options: string[];
  action: VersionAction;
  busy: boolean;
  loading: boolean;
  nodeAvailable: boolean | null;
  onVersionChange: (version: string) => void;
  onApply: (version: string) => void;
  onUninstall: () => void;
  onCopyPackage: () => void;
  onLogs: () => void;
}

const actionLabels = {
  install: 'settings.dependency.installVersion',
  update: 'settings.dependency.updateToVersion',
  rollback: 'settings.dependency.rollbackToVersion',
};

export default function SdkActions({
  name, current, target, stable, options, action, busy, loading, nodeAvailable,
  onVersionChange, onApply, onUninstall, onCopyPackage, onLogs,
}: SdkActionsProps) {
  const { t } = useTranslation();
  const [confirm, setConfirm] = useState<'uninstall' | 'rollback' | null>(null);
  const canApply = !!target && action !== 'current';
  const disabled = busy || loading || nodeAvailable === false;
  const label = action !== 'current' && target ? t(actionLabels[action], { version: 'v' + target }) : '';
  const more = t('settings.dependency.more');
  const uninstall = confirm === 'uninstall';

  return (
    <div className={styles.actions}>
      <div className={canApply ? styles.split : styles.single}>
        {canApply && (
          <button type="button" className={styles.primary} disabled={disabled} aria-label={label} title={label}
            onClick={() => action === 'rollback' ? setConfirm('rollback') : onApply(target)}>
            {t('settings.dependency.' + action)}
          </button>
        )}
        <VersionSelect value={target} current={current} stable={stable} options={options}
          disabled={busy || loading} split={canApply} onChange={onVersionChange} />
      </div>
      <Menu.Root modal={false}>
        <Menu.Trigger className={styles.more} disabled={busy} title={more} aria-label={more}>
          <More size={17} trigger="none" aria-hidden />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Positioner align="end" sideOffset={4} className={styles.positioner}>
            <Menu.Popup aria-label={more} className={styles.menu}>
              <Menu.Item onClick={onCopyPackage}>
                <Copy size={15} trigger="none" aria-hidden />{t('settings.dependency.copyPackage')}
              </Menu.Item>
              <Menu.Item onClick={onLogs}>
                <Terminal size={15} trigger="none" aria-hidden />{t('settings.dependency.installLogs')}
              </Menu.Item>
              {action !== 'install' && (
                <Menu.Item className={styles.danger} onClick={() => setConfirm('uninstall')}>
                  <Trash size={15} trigger="none" aria-hidden />{t('settings.dependency.uninstall')}
                </Menu.Item>
              )}
            </Menu.Popup>
          </Menu.Positioner>
        </Menu.Portal>
      </Menu.Root>
      {confirm && createPortal(
        <ConfirmDialog
          isOpen
          title={uninstall ? t('settings.dependency.uninstallTitle', { name }) : label}
          message={t(uninstall ? 'settings.dependency.uninstallWarning' : 'settings.dependency.rollbackWarning')}
          cancelText={t('common.cancel')}
          confirmText={t(uninstall ? 'settings.dependency.uninstall' : 'settings.dependency.rollback')}
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            setConfirm(null);
            if (uninstall && !busy) onUninstall();
            if (!uninstall && action === 'rollback' && target && !disabled) onApply(target);
          }}
        />, document.body,
      )}
    </div>
  );
}
