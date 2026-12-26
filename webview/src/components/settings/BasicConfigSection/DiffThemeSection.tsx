import FileDiffIcon from 'kubai-icons-react/line/icons/file-diff';
import styles from './style.module.less';
import { useTranslation } from 'react-i18next';
import type { DiffThemeMode } from '../../../utils/diffTheme';
import ListboxSelect from '../shared/ListboxSelect';

interface DiffThemeSectionProps {
  diffTheme: DiffThemeMode;
  onDiffThemeChange: (theme: DiffThemeMode) => void;
}

const DiffThemeSection = ({ diffTheme, onDiffThemeChange }: DiffThemeSectionProps) => {
  const { t } = useTranslation();

  const diffThemeOptions = [
    {
      value: 'follow',
      label: t('settings.basic.diffTheme.follow'),
      description: t('settings.basic.diffTheme.followDesc'),
    },
    {
      value: 'editor',
      label: t('settings.basic.diffTheme.editor'),
      description: t('settings.basic.diffTheme.editorDesc'),
    },
    {
      value: 'light',
      label: t('settings.basic.diffTheme.light'),
      description: t('settings.basic.diffTheme.lightDesc'),
    },
    {
      value: 'soft-dark',
      label: t('settings.basic.diffTheme.softDark'),
      description: t('settings.basic.diffTheme.softDarkDesc'),
    },
  ];

  return (
    <div className={styles.diffThemeSection}>
      <div className={styles.fieldHeader}>
        <FileDiffIcon size={16} trigger="parent" />
        <span className={styles.fieldLabel}>{t('settings.basic.diffTheme.label')}</span>
      </div>

      <ListboxSelect
        value={diffTheme}
        options={diffThemeOptions}
        onChange={(value) => onDiffThemeChange(value as DiffThemeMode)}
        ariaLabel={t('settings.basic.diffTheme.label')}
      />
      <div className={styles.sectionDesc}>{diffThemeOptions.find(option => option.value === diffTheme)?.description}</div>
    </div>
  );
};

export default DiffThemeSection;
