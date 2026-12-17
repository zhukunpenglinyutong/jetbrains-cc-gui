import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CLI_TOOL_DEFINITIONS, type CliToolDefinition } from '../../types/cliTool';
import { openBrowserExternal } from '../../utils/bridge';
import { copyToClipboard } from '../../utils/copyUtils';
import { type CliUpdate, useAutoChecks, useCliUpdate, useDismissal } from './useCliUpdate';
import { ProviderModelIcon } from '../shared/ProviderModelIcon';
import { commands, useUpdateController } from './CliUpdateProvider';
import { UpdateMenu } from './UpdateMenu';
import { UpdateProgress } from './UpdateProgress';
import styles from './style.module.less';

function UpdateGuide({ tool, result }: {
  tool: CliToolDefinition;
  result: CliUpdate;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<boolean>();
  const command = tool.id === 'codex' && result.homebrew ? 'brew upgrade --cask codex' : commands[tool.id];
  return (
    <div className={styles.guide}>
      <span>{t(result.homebrew ? 'settings.cli.update.brewGuide' : 'settings.cli.update.guide')}</span>
      {command && (
        <div className={styles.row}>
          <code className="code-font-surface">{command}</code>
          <button type="button" onClick={async () => setCopied(await copyToClipboard(command))}>
            <span className="codicon codicon-copy" aria-hidden="true" /> {t('settings.cli.copy')}
          </button>
          {copied !== undefined && <span role="status">{t(copied ? 'settings.cli.copied' : 'settings.cli.copyFailed')}</span>}
        </div>
      )}
      <button type="button" onClick={() => openBrowserExternal(tool.docsUrl)}>
        <span className="codicon codicon-link-external" aria-hidden="true" /> {t('settings.cli.installDialog.openDocs')}
      </button>
    </div>
  );
}

function Details({ tool, result, onClose }: { tool: CliToolDefinition; result: CliUpdate; onClose: () => void }) {
  const { t } = useTranslation();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return (
    <dialog className={styles.details} ref={dialog} onCancel={onClose} aria-label={t('settings.cli.update.details')}
      onClick={event => { if (event.target === event.currentTarget) onClose(); }}>
      <div>
        <div className={styles.row}>
          <ProviderModelIcon providerId={tool.id} size={22} />
          <strong>{t(tool.nameKey)} · {t('settings.cli.update.details')}</strong>
          <button type="button" className={styles.close} aria-label={t('common.close')} onClick={onClose}>
            <span className="codicon codicon-close" aria-hidden="true" />
          </button>
        </div>
        <p className="code-font-surface">{result.currentVersion} → {result.latestVersion}</p>
        <UpdateGuide tool={tool} result={result} />
      </div>
    </dialog>
  );
}

interface RowProps {
  tool: CliToolDefinition;
  result: CliUpdate;
  recheck: () => void;
  onOpenSettings?: () => void;
}

function UpdateRow({ tool, result, recheck, onOpenSettings }: RowProps) {
  const { t } = useTranslation();
  const controller = useUpdateController();
  const [details, setDetails] = useState(false);
  const { dismissed, dismiss, restore } = useDismissal(tool.id, result.latestVersion);
  const chat = !!onOpenSettings;
  const job = tool.id === 'codex' ? controller?.job : undefined;
  const status = job?.status;
  const working = status === 'checking' || status === 'installing' || status === 'verifying';
  const error = status === 'failed' || status === 'busy' || status === 'changed';
  const done = status === 'updated';
  const queued = status === 'queued';
  const canInstall = controller && tool.id === 'codex' && result.homebrew;
  const busy = controller?.codexBusy;
  const name = t(tool.nameKey);
  const title = t('settings.cli.update.' + (error ? 'installFailed' : status ?? 'newRelease'), { name });
  const failure = job?.steps?.at(-1)?.phase === 'verifying' ? 'verifyFailed' : 'updateFailed';
  const caption = done ? t('settings.cli.update.nextLaunch', { version: job?.version })
    : working ? 'Homebrew'
      : queued ? t('settings.cli.update.wait')
        : error ? t('settings.cli.update.' + (status === 'failed' ? failure : status))
          : `${result.currentVersion} → ${result.latestVersion}`;
  const close = done ? t('common.close') : t('settings.cli.update.later');
  function closeNotice(skip: boolean) {
    if (job) controller?.clearJob();
    if (!done) dismiss(skip);
  }
  const showDetails = () => setDetails(true);

  if (chat && dismissed && !job) return null;

  function act() {
    if (queued) controller?.clearJob();
    else if (status === 'changed') {
      controller?.clearJob();
      recheck();
    } else if (canInstall) controller.request(result);
    else showDetails();
  }

  const label = queued ? 'update.cancelQueue' : status === 'changed' ? 'update.check'
    : !canInstall ? 'update.how' : busy ? 'update.after' : error ? 'retry' : 'update.now';

  return (
    <aside className={chat ? styles.notice : styles.card} data-status={error ? 'error' : status}
      aria-label={t('settings.cli.update.available')}>
      <div className={styles.content}>
        {chat ? (
          <UpdateProgress tool={tool} result={result} job={job} title={title} caption={caption} onDetails={showDetails} />
        ) : (
          <>
            <span className={styles.logo}><ProviderModelIcon providerId={tool.id} size={26} /></span>
            <div className={styles.summary} role="status">
              <strong>{title}</strong>
              <div className={styles.caption}>
                <span className={job ? undefined : 'code-font-surface'}>{caption}</span>
                {!job && result.homebrew && <span className={styles.channel}> · Homebrew</span>}
              </div>
            </div>
            {working && <span className="codicon codicon-loading codicon-modifier-spin" role="progressbar" aria-label={title} />}
          </>
        )}
        {!working && !done && (
          <div className={styles.split}>
            <button type="button" onClick={act} title={t('settings.cli.' + label)}>
              <span>{t('settings.cli.' + label)}</span>
            </button>
            {chat && !queued && <UpdateMenu onDetails={showDetails} onDismiss={closeNotice}
              onOpenSettings={onOpenSettings} />}
          </div>
        )}
        {!working && !queued && (chat || done) && (
          <button type="button" className={styles.close} aria-label={close} title={close} onClick={() => closeNotice(false)}>
            <span className="codicon codicon-close" aria-hidden="true" />
          </button>
        )}
      </div>
      {!chat && !working && !done && (
        <div className={styles.row}>
          <button type="button" onClick={showDetails}>
            <span className="codicon codicon-info" aria-hidden="true" /> {t('settings.cli.update.details')}
          </button>
          {dismissed && <button type="button" onClick={restore}>{t('settings.cli.update.restore')}</button>}
        </div>
      )}
      {details && <Details tool={tool} result={result} onClose={() => setDetails(false)} />}
    </aside>
  );
}

// The same offer follows the user into CLI settings, including a queued or running upgrade.
export function CliUpdateNotice({ onOpenSettings }: { onOpenSettings?: () => void }) {
  const controller = useUpdateController();
  const enabled = useAutoChecks();
  if (!controller) return null;
  const { tool, current, job } = controller;
  if (onOpenSettings && !enabled && !(tool?.id === 'codex' && job)) return null;
  if (job && (!onOpenSettings || tool?.id === 'codex')) {
    const codex = CLI_TOOL_DEFINITIONS.find(item => item.id === 'codex')!;
    return <UpdateRow key="codex" tool={codex} result={job.offer}
      recheck={() => controller.codex.check(true)} onOpenSettings={onOpenSettings} />;
  }
  if (!tool || !current.result?.updateAvailable) return null;
  return <UpdateRow key={tool.id} tool={tool} result={current.result}
    recheck={() => current.check(true)} onOpenSettings={onOpenSettings} />;
}

export function CliUpdateControl({ tool }: { tool: CliToolDefinition }) {
  const { t } = useTranslation();
  const controller = useUpdateController();
  const manual = useCliUpdate(tool.id, false);
  const active = controller?.tool?.id === tool.id && !controller.job;
  const checkState = controller && tool.id === 'codex' ? controller.codex
    : controller?.tool?.id === tool.id ? controller.current : manual;
  const { result, checking, check } = checkState;
  if (!(tool.id in commands) || (tool.id === 'codex' && controller?.job)) return null;
  return (
    <div className={styles.control}>
      <div className={styles.row}>
        <button type="button" onClick={() => check(true)} disabled={checking}>
          <span className={`codicon codicon-${checking ? 'loading codicon-modifier-spin' : 'cloud-download'}`} aria-hidden="true" />
          {t('settings.cli.update.check')}
        </button>
        {!checking && result !== undefined && !result?.updateAvailable && (
          <span role="status">{result ? t('settings.cli.update.current', { version: result.currentVersion })
            : t('settings.cli.update.failed')}</span>
        )}
      </div>
      {!checking && result?.updateAvailable && !active && (
        <UpdateRow tool={tool} result={result} recheck={() => check(true)} />
      )}
    </div>
  );
}
