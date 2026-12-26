import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import ArrowRight from 'kubai-icons-react/line/icons/arrow-right';
import Check from 'kubai-icons-react/line/icons/circle-check';
import Loading from 'kubai-icons-react/line/icons/loader-circle';
import claude from '../../UsageStatistics/logos/claude-code.svg?inline';
import type { SdkStatus, DependencyVersionInfo } from '../../../types/dependency';
import { buildVersionOptions, getVersionAction, resolveVersionSelection } from './versioning';
import SdkActions from './SdkActions';
import styles from './style.module.less';

interface SdkRowProps {
  name: string;
  info?: SdkStatus;
  versionInfo?: DependencyVersionInfo;
  loading: boolean;
  busy: boolean;
  progress: string;
  failed: boolean;
  nodeAvailable: boolean | null;
  onApply: (version: string) => void;
  onUninstall: () => void;
  onRetry: () => void;
  onCopyPackage: () => void;
  onLogs: () => void;
}

function versionErrorKey(error = '') {
  if (/: (EPERM|EACCES)$/.test(error)) return 'versionCacheAccessError';
  if (error === 'NPM_QUERY_TIMEOUT') return 'versionQueryTimeout';
  if (/: (ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)$/.test(error)) {
    return 'versionQueryNetworkError';
  }
  return 'versionQueryFailed';
}

export default function SdkRow({
  name, info, versionInfo, loading, busy, progress, failed, nodeAvailable, onApply, onUninstall,
  onRetry, onCopyPackage, onLogs,
}: SdkRowProps) {
  const { t } = useTranslation();
  const [selected, setSelected] = useState<string>();
  const installed = info?.status === 'installed';
  const installedVersion = installed ? info.installedVersion : undefined;
  const options = buildVersionOptions({
    availableVersions: versionInfo?.versions,
    fallbackVersions: versionInfo?.fallbackVersions,
    installedVersion,
  });
  const remoteLatest = versionInfo?.source === 'remote'
    ? versionInfo.latestVersion ?? info?.latestVersion
    : undefined;
  const { current, stable, target } = resolveVersionSelection(options, installedVersion, remoteLatest, selected);
  const action = getVersionAction({ installed, installedVersion: current, requestedVersion: target });
  const isLatest = current && current === stable && action === 'current';
  const targetLabel = target === stable ? 'settings.dependency.latestStableVersion' : 'settings.dependency.targetVersionValue';

  return (
    <section className={styles.sdk} aria-label={name}>
      <div className={styles.row}>
        <img src={claude} alt="" className={styles.logo} />
        <div className={styles.identity}>
          <h4>{name}</h4>
          <div className={styles.summary}>
            {current && (
              <span className={styles.number} title={t('settings.dependency.installedVersion', { version: 'v' + current })}>
                v{current}
              </span>
            )}
            {!installed && <span>{t('settings.cli.status.notInstalled')}</span>}
            {info?.runtimeKind === 'cli' && <span>{t('settings.dependency.cliTransportBadge', { transport: info.transport || 'app-server' })}</span>}
            {target && action !== 'current' && <>
              <ArrowRight size={13} trigger="none" aria-hidden />
              <span className={styles.number} title={t(targetLabel, { version: 'v' + target })}>v{target}</span>
            </>}
            {isLatest && <span className={styles.latest}><Check size={13} trigger="none" aria-hidden />{t('settings.dependency.upToDate')}</span>}
          </div>
        </div>
        <SdkActions name={name} current={current} stable={stable} target={target} action={action} options={options}
          loading={loading} busy={busy} nodeAvailable={nodeAvailable} onVersionChange={setSelected}
          onApply={onApply} onUninstall={onUninstall} onCopyPackage={onCopyPackage} onLogs={onLogs} />
      </div>
      {(progress || loading) && <div className={styles.progress} role="status">
        <Loading size={14} trigger="none" aria-hidden className="codicon-modifier-spin" />
        {progress || t('settings.dependency.loadingVersions')}
      </div>}
      {failed && <div className={styles.error} role="alert">{t('settings.dependency.operationFailed')}</div>}
      {versionInfo?.source === 'fallback' && <div className={styles.hint}>
        <div>
          {versionInfo.versions.length > 0 && <div>{t('settings.dependency.versionSourceFallback')}</div>}
          <div>{t('settings.dependency.' + versionErrorKey(versionInfo.error))}</div>
        </div>
        <button type="button" className={styles.link} onClick={onRetry} disabled={loading || busy}>{t('settings.cli.retry')}</button>
      </div>}
      {action === 'rollback' && !busy && <p className={styles.hint}>{t('settings.dependency.rollbackWarning')}</p>}
    </section>
  );
}
