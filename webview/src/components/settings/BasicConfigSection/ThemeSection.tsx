import ListboxSelect from '../shared/ListboxSelect';
import styles from './style.module.less';
import { useTranslation } from 'react-i18next';

interface ThemeSectionProps {
  theme: 'light' | 'dark' | 'system';
  onThemeChange: (theme: 'light' | 'dark' | 'system') => void;
}

const ThemeSection = ({ theme, onThemeChange }: ThemeSectionProps) => {
  const { t } = useTranslation();

  return (
    <div className={styles.themeSection}>
      <span className={styles.fieldLabel}>{t('settings.basic.theme.label')}</span>
      <ListboxSelect value={theme} ariaLabel={t('settings.basic.theme.label')}
        options={['system', 'light', 'dark'].map(value => ({ value, label: t('settings.basic.theme.' + value) }))}
        onChange={value => onThemeChange(value as ThemeSectionProps['theme'])} />
    </div>
  );
};

export default ThemeSection;
