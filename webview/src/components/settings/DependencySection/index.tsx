import { useContext, useState } from 'react';
import ArrowLeft from 'kubai-icons-react/line/icons/arrow-left';
import ChevronRight from 'kubai-icons-react/line/icons/chevron-right';
import Help from 'kubai-icons-react/line/icons/circle-help';
import Refresh from 'kubai-icons-react/line/icons/sync';
import Terminal from 'kubai-icons-react/line/icons/square-terminal';
import codex from '../../UsageStatistics/logos/codex.svg?inline';
import { copyToClipboard } from '../../../utils/copyUtils';
import { SearchContext } from '../preview/SearchResults';
import { SDK_DEFINITIONS, useDependencySection, type DependencySectionProps } from './useDependencySection';
import SdkRow from './SdkRow';
import ListStatus from './ListStatus';
import InstallLogs from './InstallLogs';
import styles from './style.module.less';

export default function DependencySection({ addToast, isActive }: DependencySectionProps) {
  const settings = useContext(SearchContext);
  const [detail, setDetail] = useState<'logs' | 'help' | null>(null);
  const {
    t, language, loading, statusError, installingSdk, uninstallingSdk, updatingSdk, installLogs, failedSdk,
    nodeAvailable, sdkStatus, sdkVersions, loadingVersions, handleApply, handleUninstall,
    handleCheckUpdates, handleRetryStatus, handleRetryVersions,
  } = useDependencySection({ addToast, isActive });
  const busy = !!(installingSdk || uninstallingSdk || updatingSdk);
  const checking = Object.values(loadingVersions).some(Boolean);
  const openLogs = () => setDetail('logs');
  const copy = async (value: string) => {
    const ok = await copyToClipboard(value);
    addToast?.(t(ok ? 'settings.cli.copied' : 'settings.cli.copyFailed'), ok ? 'success' : 'error');
  };

  return (
    <div className={styles.dependencySection} lang={language}>
      <div hidden={detail !== null}>
        <header className={styles.heading}>
          <h3>{t('settings.dependency.title')}</h3>
          <button type="button" className={styles.quiet} onClick={handleCheckUpdates}
            disabled={loading || statusError || busy || checking} aria-label={t('settings.cli.update.check')}
            title={t('settings.cli.update.check')}>
            <Refresh size={15} trigger="none" aria-hidden className={checking ? 'codicon-modifier-spin' : ''} />
            <span>{t('settings.cli.update.check')}</span>
          </button>
        </header>
        {nodeAvailable === false && (
          <div className={styles.hint} role="alert">
            <span>{t('settings.dependency.nodeNotConfigured')}</span>
            <button type="button" className={styles.link} onClick={() => settings?.navigate('basic', 'environment')}>
              {t('settings.dependency.configure')}
            </button>
          </div>
        )}
        {loading || statusError ? <ListStatus loading={loading} onRetry={handleRetryStatus} /> :
          SDK_DEFINITIONS.map(sdk => {
            const info = sdkStatus[sdk.id];
            const progress = installingSdk === sdk.id ? t('settings.dependency.installing')
              : uninstallingSdk === sdk.id ? t('settings.dependency.uninstalling')
              : updatingSdk === sdk.id ? t('settings.dependency.updating') : '';
            return (
              <SdkRow key={sdk.id + ':' + info?.installedVersion} name={t(sdk.nameKey)} info={info}
                versionInfo={sdkVersions[sdk.id]} loading={loadingVersions[sdk.id]} busy={busy}
                progress={progress} failed={failedSdk === sdk.id} nodeAvailable={nodeAvailable}
                onApply={version => handleApply(sdk.id, version)}
                onUninstall={() => handleUninstall(sdk.id)} onRetry={() => handleRetryVersions(sdk.id)}
                onCopyPackage={() => copy(sdk.packageName)} onLogs={openLogs} />
            );
          })}
        <button type="button" className={styles.codex} onClick={() => settings?.navigate('providers', 'cli')}>
          <img src={codex} alt="" className={styles.logo} />
          <span className={styles.identity}>
            <strong>{t('settings.cli.tools.codex.name')}</strong>
            <span className={styles.summary}>{t('settings.dependency.codexMigratedTitle')}</span>
          </span>
          <span className={styles.manage}>{t('settings.dependency.manage')}</span>
          <ChevronRight size={15} trigger="none" aria-hidden />
        </button>
        <footer className={styles.footer}>
          <button type="button" className={styles.quiet} onClick={openLogs}>
            <Terminal size={15} trigger="none" aria-hidden />{t('settings.dependency.installLogs')}
          </button>
          <button type="button" className={styles.quiet} onClick={() => setDetail('help')}>
            <Help size={15} trigger="none" aria-hidden />{t('settings.dependency.installHelp')}
          </button>
        </footer>
      </div>
      {detail && (
        <div className={styles.detail}>
          <button type="button" className={styles.quiet} onClick={() => setDetail(null)} autoFocus>
            <ArrowLeft size={15} trigger="none" aria-hidden />{t('settings.dependency.title')}
          </button>
          {detail === 'logs' ? (
            <InstallLogs logs={installLogs} busy={busy} onCopy={() => copy(installLogs)} />
          ) : (
            <>
              <h3>{t('settings.dependency.installHelp')}</h3>
              <p>{t('settings.dependency.description')}</p>
              {SDK_DEFINITIONS.map(sdk => (
                <section key={sdk.id}>
                  <h4>{t(sdk.nameKey)}</h4>
                  <p>{t(sdk.description)}</p>
                  {sdkStatus[sdk.id]?.installPath && <code>{sdkStatus[sdk.id].installPath}</code>}
                  <p>{t('settings.dependency.installPolicyTip')}</p>
                  <button type="button" className={styles.link} onClick={openLogs}>{t('settings.dependency.installLogs')}</button>
                </section>
              ))}
              <section>
                <h4>{t('settings.cli.tools.codex.name')}</h4>
                <p>{t('settings.dependency.codexMigratedDesc')}</p>
                <button type="button" className={styles.link} onClick={() => settings?.navigate('providers', 'cli')}>
                  {t('settings.dependency.manage')}<ChevronRight size={14} trigger="none" aria-hidden />
                </button>
              </section>
            </>
          )}
        </div>
      )}
    </div>
  );
}
