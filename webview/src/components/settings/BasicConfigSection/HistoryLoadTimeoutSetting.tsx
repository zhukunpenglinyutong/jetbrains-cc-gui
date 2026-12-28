import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../preview/rows.module.less';
import { SettingRow } from '../preview/SettingRow';
import {
  DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS,
  MAX_HISTORY_LOAD_TIMEOUT_SECONDS,
  MIN_HISTORY_LOAD_TIMEOUT_SECONDS,
  clampHistoryLoadTimeoutSeconds,
} from '../../../utils/historyLoadTimeout';

interface HistoryLoadTimeoutSettingProps {
  seconds?: number;
  onChange?: (seconds: number) => void;
}

export function HistoryLoadTimeoutSetting({
  seconds = DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS,
  onChange = () => {},
}: HistoryLoadTimeoutSettingProps) {
  const { t } = useTranslation();
  const [input, setInput] = useState(String(seconds));

  useEffect(() => setInput(String(seconds)), [seconds]);

  const commit = () => {
    const bounded = clampHistoryLoadTimeoutSeconds(input);
    setInput(String(bounded));
    if (input !== String(seconds)) onChange(bounded);
  };

  return (
    <SettingRow id="history" seconds={seconds} hint={t('preview.history.hint')}>
      <label className={styles.seconds}>
        <input
          type="number"
          aria-label={t('settings.basic.historyLoadTimeout.label')}
          min={MIN_HISTORY_LOAD_TIMEOUT_SECONDS}
          max={MAX_HISTORY_LOAD_TIMEOUT_SECONDS}
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              commit();
            }
          }}
        />
        <span>{t('settings.basic.historyLoadTimeout.unit')}</span>
      </label>
    </SettingRow>
  );
}
