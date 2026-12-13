import { useTranslation } from 'react-i18next';
import {
  type CliToolDefinition,
  type CliToolId,
} from '../../../types/cliTool';
import styles from './style.module.less';

interface CliToolActionsProps {
  tool: CliToolDefinition;
  installed: boolean;
  switcherHidden: boolean;
  onToggleSwitcherVisibility: (id: CliToolId, hidden: boolean) => void;
  onOpenInstall: (id: CliToolId) => void;
}

/**
 * Trailing actions of a CLI tool row. The visibility eye is always last so it
 * forms one column across installed and missing rows.
 */
const CliToolActions = ({
  tool,
  installed,
  switcherHidden,
  onToggleSwitcherVisibility,
  onOpenInstall,
}: CliToolActionsProps) => {
  const { t } = useTranslation();
  const installGuideLabel = t('settings.cli.viewInstallGuide');
  const visibilityLabel = switcherHidden
    ? t('settings.cli.visibility.show', { defaultValue: 'Show in provider switcher' })
    : t('settings.cli.visibility.hide', { defaultValue: 'Hide in provider switcher' });

  return (
    <div className={styles.cliActions}>
      {installed ? null : (
        <button
          type="button"
          className={styles.primaryBtn}
          onClick={() => onOpenInstall(tool.id)}
          title={installGuideLabel}
          aria-label={installGuideLabel}
        >
          <span className="codicon codicon-desktop-download" aria-hidden="true" />
          <span className={styles.primaryBtnLabel}>{installGuideLabel}</span>
        </button>
      )}
      <button
        type="button"
        className={styles.iconBtn}
        onClick={() => onToggleSwitcherVisibility(tool.id, !switcherHidden)}
        data-tooltip={visibilityLabel}
        title={visibilityLabel}
        aria-label={visibilityLabel}
        aria-pressed={switcherHidden}
      >
        <span className={`codicon ${switcherHidden ? 'codicon-eye-closed' : 'codicon-eye'}`} />
      </button>
    </div>
  );
};

export default CliToolActions;
