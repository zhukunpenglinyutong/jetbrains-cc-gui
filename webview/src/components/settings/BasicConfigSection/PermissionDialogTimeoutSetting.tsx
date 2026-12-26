import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../preview/rows.module.less';
import { SettingRow } from '../preview/SettingRow';
import {
  DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS,
  MAX_PERMISSION_DIALOG_TIMEOUT_SECONDS,
  MIN_PERMISSION_DIALOG_TIMEOUT_SECONDS,
  clampPermissionDialogTimeoutSeconds,
} from '../../../utils/permissionDialogTimeout';

export interface PermissionDialogTimeoutSettingProps {
  permissionDialogTimeoutSeconds?: number;
  onPermissionDialogTimeoutChange?: (seconds: number) => void;
}

export function PermissionDialogTimeoutSetting({
  permissionDialogTimeoutSeconds = DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS,
  onPermissionDialogTimeoutChange = () => {},
}: PermissionDialogTimeoutSettingProps) {
  const { t } = useTranslation();
  const [timeoutInputValue, setTimeoutInputValue] = useState(String(permissionDialogTimeoutSeconds));

  useEffect(() => {
    setTimeoutInputValue(String(permissionDialogTimeoutSeconds));
  }, [permissionDialogTimeoutSeconds]);

  const commitTimeout = () => {
    const clamped = clampPermissionDialogTimeoutSeconds(timeoutInputValue);
    if (timeoutInputValue !== String(permissionDialogTimeoutSeconds)) onPermissionDialogTimeoutChange(clamped);
    setTimeoutInputValue(String(clamped));
  };

  return (
    <SettingRow id="permission" seconds={permissionDialogTimeoutSeconds} hint={t('preview.permission.hint')}>
      <label className={styles.seconds}>
        <input
          type="number"
          aria-label={t('settings.basic.permissionDialogTimeout.label')}
          min={MIN_PERMISSION_DIALOG_TIMEOUT_SECONDS}
          max={MAX_PERMISSION_DIALOG_TIMEOUT_SECONDS}
          value={timeoutInputValue}
          onChange={(e) => {
            setTimeoutInputValue(e.target.value);
          }}
          onBlur={commitTimeout}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commitTimeout();
            }
          }}
        />
        <span>{t('settings.basic.permissionDialogTimeout.unit')}</span>
      </label>
    </SettingRow>
  );
}
