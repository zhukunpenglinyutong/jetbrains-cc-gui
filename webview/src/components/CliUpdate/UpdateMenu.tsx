import { useTranslation } from 'react-i18next';
import { useUpdatePopup } from './useUpdatePopup';
import { useUpdateController } from './CliUpdateProvider';
import { setAutoChecks } from './useCliUpdate';
import styles from './style.module.less';

interface Props {
  onDetails: () => void;
  onDismiss: (skip: boolean) => void;
  onOpenSettings: () => void;
}

export function UpdateMenu({ onDetails, onDismiss, onOpenSettings }: Props) {
  const { t } = useTranslation();
  const controller = useUpdateController();
  const { buttonRef, dropdownRef, open, setOpen, close, onKeyDown, style } = useUpdatePopup('right');

  function item(icon: string, label: string, action: () => void) {
    return (
      <button type="button" onClick={() => {
        close();
        action();
      }}>
        <span className={`codicon codicon-${icon}`} aria-hidden="true" />
        {t('settings.cli.update.' + label)}
      </button>
    );
  }

  return (
    <div className={styles.more} onKeyDown={onKeyDown}>
      <button type="button" ref={buttonRef} aria-label={t('settings.cli.update.more')} aria-expanded={open}
        onClick={() => setOpen(value => !value)}>
        <span className="codicon codicon-chevron-down" aria-hidden="true" />
      </button>
      {open && (
        <div className={styles.menu} ref={dropdownRef} style={style}>
          {item('info', 'details', onDetails)}
          <hr />
          {item('history', 'later', () => onDismiss(false))}
          {item('circle-slash', 'skip', () => onDismiss(true))}
          {item('bell-slash', 'disable', () => {
            if (controller?.tool?.id === 'codex') controller.clearJob();
            setAutoChecks(false);
          })}
          <hr />
          {item('settings-gear', 'settings', onOpenSettings)}
        </div>
      )}
    </div>
  );
}
