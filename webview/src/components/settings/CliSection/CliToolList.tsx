import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import CliToolCard from './CliToolCard';
import DshConnectionCard from './DshConnectionCard';
import GeminiIdleReapCard from './GeminiIdleReapCard';
import {
  CLI_TOOL_DEFINITIONS,
  type CliStatusMap,
  type CliToolDefinition,
  type CliToolId,
} from '../../../types/cliTool';
import styles from './style.module.less';

interface CliToolListProps {
  loading: boolean;
  statusError: boolean;
  statusMap: CliStatusMap;
  onRefresh: () => void;
  onOpenInstall: (id: CliToolId) => void;
  onOpenDocs: (url: string) => void;
  hiddenProviders: ReadonlySet<string>;
  onToggleSwitcherVisibility: (id: CliToolId, hidden: boolean) => void;
}

const CliToolList = ({
  loading,
  statusError,
  statusMap,
  onRefresh,
  onOpenInstall,
  onOpenDocs,
  hiddenProviders,
  onToggleSwitcherVisibility,
}: CliToolListProps) => {
  const { t } = useTranslation();
  const [missingCollapsed, setMissingCollapsed] = useState(false);

  if (loading && Object.keys(statusMap).length === 0) {
    return (
      <div className={styles.cliList}>
        <div className={styles.loadingState}>
          <span className="codicon codicon-loading codicon-modifier-spin" />
          <span>{t('settings.cli.loading')}</span>
        </div>
      </div>
    );
  }

  if (statusError && Object.keys(statusMap).length === 0) {
    return (
      <div className={styles.cliList}>
        <div className={styles.errorState}>
          <span className="codicon codicon-warning" />
          <span>{t('settings.cli.loadFailed')}</span>
          <button type="button" className={styles.refreshBtn} onClick={onRefresh}>
            <span className="codicon codicon-refresh" />
            {t('settings.cli.retry')}
          </button>
        </div>
      </div>
    );
  }

  const isInstalled = (tool: CliToolDefinition) => statusMap[tool.id]?.installed === true;
  const installedTools = CLI_TOOL_DEFINITIONS.filter(isInstalled);
  const missingTools = CLI_TOOL_DEFINITIONS.filter((tool) => !isInstalled(tool));

  const renderTool = (tool: CliToolDefinition) => (
    <CliToolCard
      key={tool.id}
      tool={tool}
      status={statusMap[tool.id]}
      onOpenInstall={onOpenInstall}
      onOpenDocs={onOpenDocs}
      switcherHidden={hiddenProviders.has(tool.id)}
      onToggleSwitcherVisibility={onToggleSwitcherVisibility}
      // Only installed tools carry live extras: the DSH host and Gemini's idle-reap window.
      subRow={tool.id === 'dsh' && isInstalled(tool) ? <DshConnectionCard nested /> : undefined}
      extraDetails={tool.id === 'gemini' && isInstalled(tool) ? <GeminiIdleReapCard /> : undefined}
    />
  );

  return (
    <div className={styles.cliList}>
      {installedTools.length > 0 ? (
        <section data-testid="cli-installed-group">
          <h5 className={styles.groupLabel}>
            {`${t('settings.cli.status.installed')} · ${installedTools.length}`}
          </h5>
          <div className={styles.cliGroup}>{installedTools.map(renderTool)}</div>
        </section>
      ) : null}
      {missingTools.length > 0 ? (
        <section data-testid="cli-missing-group">
          <h5 className={styles.groupLabel}>
            <button
              type="button"
              className={styles.groupToggle}
              aria-expanded={!missingCollapsed}
              onClick={() => setMissingCollapsed((prev) => !prev)}
            >
              <span
                className={`codicon ${missingCollapsed ? 'codicon-chevron-right' : 'codicon-chevron-down'}`}
                aria-hidden="true"
              />
              {`${t('settings.cli.status.notInstalled')} · ${missingTools.length}`}
            </button>
          </h5>
          {missingCollapsed ? null : (
            <div className={styles.cliGroup}>{missingTools.map(renderTool)}</div>
          )}
        </section>
      ) : null}
    </div>
  );
};

export default CliToolList;
