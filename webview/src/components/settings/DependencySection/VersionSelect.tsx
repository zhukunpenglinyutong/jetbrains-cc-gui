import { Menu } from '@base-ui/react/menu';
import Check from 'kubai-icons-react/line/icons/check';
import ChevronDown from 'kubai-icons-react/line/icons/chevron-down';
import { useTranslation } from 'react-i18next';
import styles from './style.module.less';

interface VersionSelectProps {
  value?: string;
  current?: string;
  stable?: string;
  options: string[];
  split: boolean;
  disabled: boolean;
  onChange: (version: string) => void;
}

export default function VersionSelect({ value, current, stable, options, split, disabled, onChange }: VersionSelectProps) {
  const { t } = useTranslation();
  const label = t('settings.dependency.targetVersion');
  const triggerLabel = value ? t('settings.dependency.targetVersionValue', { version: 'v' + value }) : label;

  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className={styles.picker} disabled={disabled || !options.length}
        title={triggerLabel} aria-label={triggerLabel}>
        {!split && t('settings.dependency.version')}
        <ChevronDown size={13} trigger="none" aria-hidden />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Positioner align="end" sideOffset={4} className={styles.positioner}>
          <Menu.Popup className={styles.menu} aria-label={label}>
            <VersionOptions value={value} current={current} stable={stable} options={options} onChange={onChange} />
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.Root>
  );
}

// The registry can return hundreds of releases. Build their elements only while the portal is mounted.
function VersionOptions({ value, current, stable, options, onChange }: Omit<VersionSelectProps, 'split' | 'disabled'>) {
  const { t } = useTranslation();
  return (
    <Menu.RadioGroup value={value} onValueChange={onChange}>
      {options.map(option => {
        const version = 'v' + option;
        const installed = option === current;
        const latest = option === stable;
        const name = installed ? t('settings.dependency.installedVersion', { version })
          : latest ? t('settings.dependency.latestStableVersion', { version }) : version;
        return (
          <Menu.RadioItem key={option} value={option} aria-label={name} closeOnClick>
            <span className={styles.number}>{version}</span>
            {installed && <small>{t('settings.dependency.currentVersionAction')}</small>}
            {!installed && latest && <small>{t('settings.dependency.latestStable')}</small>}
            <Menu.RadioItemIndicator className={styles.selected}>
              <Check size={14} trigger="none" aria-hidden />
            </Menu.RadioItemIndicator>
          </Menu.RadioItem>
        );
      })}
    </Menu.RadioGroup>
  );
}
