import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDropdownPosition } from '../../hooks/useDropdownPosition';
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
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const { positionedStyle, maxHeight, recalculate } = useDropdownPosition({
    buttonRef, dropdownRef, preferredAlignment: 'right', minWidth: 204,
  });

  useLayoutEffect(() => {
    if (!open) return;
    recalculate();
    dropdownRef.current?.querySelector('button')?.focus({ preventScroll: true });
    window.addEventListener('resize', recalculate);
    return () => window.removeEventListener('resize', recalculate);
  }, [open, recalculate]);

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      const target = event.target as Node;
      if (!buttonRef.current?.contains(target) && !dropdownRef.current?.contains(target)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [open]);

  function item(icon: string, label: string, action: () => void) {
    return (
      <button type="button" onClick={() => {
        setOpen(false);
        buttonRef.current?.focus({ preventScroll: true });
        action();
      }}>
        <span className={`codicon codicon-${icon}`} aria-hidden="true" />
        {t('settings.cli.update.' + label)}
      </button>
    );
  }

  return (
    <div className={styles.more} onKeyDown={event => {
      if (event.key === 'Escape' && open) {
        event.stopPropagation();
        setOpen(false);
        buttonRef.current?.focus();
      }
    }}>
      <button type="button" ref={buttonRef} aria-label={t('settings.cli.update.more')} aria-expanded={open}
        onClick={() => setOpen(value => !value)}>
        <span className="codicon codicon-chevron-down" aria-hidden="true" />
      </button>
      {open && (
        <div className={styles.menu} ref={dropdownRef} style={{ ...positionedStyle, maxHeight }}>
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
