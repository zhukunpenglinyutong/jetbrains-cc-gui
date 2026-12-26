import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import Copy from 'kubai-icons-react/line/icons/copy';
import styles from './style.module.less';

interface InstallLogsProps {
  logs: string;
  busy: boolean;
  onCopy: () => void;
}

export default function InstallLogs({ logs, busy, onCopy }: InstallLogsProps) {
  const { t } = useTranslation();
  const output = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (output.current) output.current.scrollTop = output.current.scrollHeight;
  }, [logs]);

  return (
    <>
      <header className={styles.heading}>
        <h3>{t('settings.dependency.installLogs')}</h3>
        {logs && <button type="button" className={styles.quiet} onClick={onCopy} aria-label={t('settings.dependency.copyLogs')}>
          <Copy size={15} trigger="none" aria-hidden /><span>{t('settings.dependency.copyLogs')}</span>
        </button>}
      </header>
      {logs ? <pre className={styles.logs} ref={output} tabIndex={0}>{logs}</pre>
        : <p>{t(busy ? 'settings.dependency.waitingForLogs' : 'settings.dependency.noLogs')}</p>}
    </>
  );
}
