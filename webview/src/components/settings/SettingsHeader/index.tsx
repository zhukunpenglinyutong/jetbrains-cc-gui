import styles from './style.module.less';
import { useTranslation } from 'react-i18next';

interface SettingsHeaderProps {
  usage?: boolean;
  onClose: () => void;
}

const SettingsHeader = ({ onClose, usage }: SettingsHeaderProps) => {
  const { t } = useTranslation();

  return (
    <div className={styles.header}>
      <div className={styles.headerLeft}>
        <button className={styles.backBtn} aria-label={t('common.back')} onClick={onClose}>
          <span className="codicon codicon-arrow-left" />
        </button>
        <h2 className={styles.title} style={usage ? { fontSize: 14 } : undefined}>{t(usage ? 'settings.usage' : 'settings.title')}</h2>
      </div>
      {usage && <div id="usage-actions" />}
    </div>
  );
};

export default SettingsHeader;
